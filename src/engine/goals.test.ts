import { describe, expect, it } from 'vitest';
import type { FocusTask, GoalEvent } from '../types';
import { activeTasks, unreadGoals, latest, migrateGoals, retentionMs, rollbackItems, updateGoals } from './goals';

const now = new Date(2026, 10, 20, 12).getTime();
const root: FocusTask = { id: 'mine', name: '背 50 个单词', createdAt: 1, done: false };
const step = { ...root, name: '复习', id: 'step', parentId: 'mine', done: true };
const add: GoalEvent = { action: 'add_goal', goalId: 'one', actor: 'Helper', name: root.name, seq: 1, peerId: 'a', at: now };
const rename: GoalEvent = { ...add, baseRevision: 1, seq: 2, action: 'rename_goal', name: '背 30 个单词' };

function setup(tasks: FocusTask[] = []) {
  const state = migrateGoals(tasks, now);
  const send = (...events: GoalEvent[]) => updateGoals(state, { type: 'receive', batch: { stream: 's', events } }, now);
  return { state, send };
}

describe('今日小目标', () => {
  it('preserves one assistant request across pages and puts the next request first', () => {
    const { state, send } = setup([root]);
    send({ ...add, requestId: 'first' });
    send({ ...add, requestId: 'first', seq: 2, goalId: 'two' });
    send({ ...add, requestId: 'next', seq: 3, goalId: 'three' });
    expect(state.goals.map(g => g.id)).toEqual(['three', 'one', 'two', 'mine']);
  });

  it('preserves goal and step order on explicit order mode change', () => {
    const { state } = setup([{ ...root, id: 'other' }, root, step, { ...step, id: 'next', done: false }]);
    updateGoals(state, { type: 'split', parentId: root.id, names: [], ordered: true }, now);
    expect(activeTasks(state).map(t => t.id)).toEqual(['other', 'mine', 'step', 'next']);
  });

  it('inserts new untimed roots first while preserving order on edit, toggle, reopen and split', () => {
    const { state } = setup([root, { ...root, id: 'b' }, { ...root, id: 'c', plan: now }]);
    const ids = () => state.goals.map(g => g.id);
    const edit = (id: string, name: string) =>
      updateGoals(state, { type: 'tree', op: 'edit', ids: [id], patch: { name } }, now);
    updateGoals(state, { type: 'add', id: 'fresh', name: '新目标' }, now);
    expect(ids()).toEqual(['fresh', 'mine', 'b', 'c']);
    edit('b', 'changed');
    expect(ids()).toEqual(['fresh', 'mine', 'b', 'c']);
    updateGoals(state, { type: 'tree', op: 'batchEdit', edits: [{ ids: ['b'], patch: { name: 'batch' } }] }, now);
    expect(ids()).toEqual(['fresh', 'mine', 'b', 'c']);
    updateGoals(state, { type: 'toggle', id: 'b' }, now);
    updateGoals(state, { type: 'reopen', id: 'b' }, now);
    expect(ids()).toEqual(['fresh', 'mine', 'b', 'c']);
    updateGoals(state, { type: 'split', parentId: 'b', names: ['子一', '子二'], ordered: false }, now);
    expect(ids()).toEqual(['fresh', 'mine', 'b', 'c']);
    expect(latest(state.goals[2]).items.slice(1).map(t => t.name)).toEqual(['子一', '子二']);
    updateGoals(state, { type: 'tree', op: 'move', id: 'b', target: 'mine', place: 'before' }, now);
    updateGoals(state, { type: 'tree', op: 'edit', ids: ['b'], patch: { folded: true } }, now);
    edit('c', 'scheduled');
    expect(ids()).toEqual(['fresh', 'b', 'mine', 'c']);
  });

  it.each([true, false])('places imported subtasks by parent ordering and preserves order on edit (ordered=%s)', ordered => {
    const { state } = setup([{ ...root, ordered }, { ...step, done: false }]);
    updateGoals(state, { type: 'tree', op: 'import', parentId: root.id, text: 'A\n  B\nC' }, now);
    const names = () => activeTasks(state).slice(1).map(t => t.name);
    expect(names()).toEqual(ordered ? [step.name, 'A', 'B', 'C'] : ['A', 'B', 'C', step.name]);
    const idA = activeTasks(state).find(t => t.name === 'A')!.id;
    updateGoals(state, { type: 'tree', op: 'edit', ids: [idA], patch: { name: 'A1' } }, now, 'assistant');
    expect(names()).toEqual(ordered ? [step.name, 'A1', 'B', 'C'] : ['A1', 'B', 'C', step.name]);
    expect(activeTasks(state).find(t => t.name === 'B')?.parentId).toBe(idA);
  });

  it('preserves goal order on assistant rename and appends subtasks at the end', () => {
    const { state, send } = setup();
    send(add, { ...add, goalId: 'two', seq: 2 }, { ...rename, seq: 3 });
    expect(state.goals.map(g => g.id)).toEqual(['two', 'one']);
    const append: GoalEvent = { ...add, action: 'append_goal', baseRevision: 2, seq: 4, name: 'A' };
    send(append, { ...append, baseRevision: 3, seq: 5, name: 'B' });
    send(append);
    expect(state.goals.map(g => g.id)).toEqual(['two', 'one']);
    expect(latest(state.goals[1]).items.slice(1).map(t => t.name)).toEqual(['A', 'B']);
  });

  it('preserves migrated order, namesakes and completed steps without fabricating past actions', () => {
    const tasks = [root, step, { ...root, id: 'second' }];
    const { state, send } = setup(tasks);
    expect(activeTasks(state)).toEqual(tasks);
    expect(state.goals[0].versions).toHaveLength(1);
    send(add, rename);
    expect(state.selected).toBe('mine');
    expect(activeTasks(state).slice(1)).toEqual(tasks);
    const orphan = setup([step]).state;
    expect(activeTasks(orphan)).toEqual([{ ...step, parentId: undefined }]);
  });

  it('does not select remote goals, lose intermediate changes or repeat a batch on restart', () => {
    const { state, send } = setup();
    const events = [add, rename, { ...rename, name: '背 20 个单词', seq: 3, baseRevision: 2 }];
    send(...events);
    expect(state.selected).toBeNull();
    expect(state.goals[0].versions.map(v => v.items[0].name)).toEqual(events.map(e => e.name));
    const reopened = structuredClone(state);
    updateGoals(reopened, { type: 'receive', batch: { stream: 's', events } }, now + 1);
    expect(reopened).toEqual(state);
    updateGoals(state, { type: 'read' }, now);
    expect(state.goals[0].versions.every(v => !v.unread)).toBe(true);
    expect(state.goals[0].versions).toHaveLength(3);
  });

  it('跨日接收，不允许无版本或其他助手写入', () => {
    const { state, send } = setup();
    send({ ...add, at: now - 86400000 }, { ...rename, baseRevision: undefined },
      { ...rename, seq: 3, peerId: 'other' });
    expect(activeTasks(state)[0].name).toBe(add.name);
    expect(state.pending).toEqual([]);
  });

  it.each([false, true])('previews and restores the chosen scope, full=%s, with optimistic revisions', full => {
    const { state, send } = setup();
    send(add, rename);
    const goal = state.goals[0];
    expect(latest(goal).items[0].plan).toBe('none');
    updateGoals(state,{type:'tree',op:'edit',ids:['one'],patch:{plan:'none'}},now);
    updateGoals(state, { type: 'add', id: 'child', parentId: 'one', name: '复习' }, now);
    updateGoals(state, { type: 'toggle', id: 'child' }, now);
    const prior = latest(goal).items;
    updateGoals(state, { type: 'toggle', id: 'one' }, now);
    expect(latest(goal).items).toBe(prior);
    const preview = rollbackItems(goal, 0, full);
    updateGoals(state, { type: 'rollback', id: 'one', expected: 5, version: 0, full }, now);
    expect(activeTasks(state)).toEqual(preview);
    expect(preview[0]).toMatchObject({ name: add.name, done: !full });
    expect(preview.length).toBe(full ? 1 : 2);
    if (!full) expect(preview[1].done).toBe(true);
    expect(goal.versions[4].items).toEqual(prior);
    expect(goal.versions).toHaveLength(6);
    send(rename, { ...rename, seq: 3, baseRevision: 5 });
    expect(state.pending).toEqual([]);
    expect(latest(goal).items[0].name).toBe(add.name);
    updateGoals(state, { type: 'rollback', id: 'one', expected: 6, version: 4, full: true }, now);
    expect(activeTasks(state)).toEqual(prior);
    const last = { ...rename, seq: 4, baseRevision: 7, name: '背 10 个单词' };
    send(last, { ...last, seq: 5, name: '迟到' });
    expect(latest(goal).items[0].name).toBe(last.name);
    expect(goal.revision).toBe(8);
  });

  it('will not apply a stale preview after local progress changes', () => {
    const { state } = setup([root, step]);
    updateGoals(state, { type: 'toggle', id: 'step' }, now);
    expect(() => updateGoals(state, { type: 'rollback', id: 'mine', expected: 1, version: 0, full: true }, now))
      .toThrow('重新预览');
    expect(activeTasks(state)[1].done).toBe(false);
  });

  it('restores a removed group and its history before expiry and forgets it on day 30', () => {
    const { state, send } = setup();
    send(add);
    updateGoals(state, { type: 'add', id: 'child', parentId: 'one', name: '复习' }, now);
    const original = activeTasks(state);
    updateGoals(state, { type: 'remove', id: 'one' }, now);
    send(rename);
    expect(activeTasks(state)).toEqual([]);
    updateGoals(state, { type: 'restore', id: 'one' }, now + retentionMs - 1);
    expect(activeTasks(state)).toEqual(original);
    expect(state.goals[0].versions).toHaveLength(4);
    updateGoals(state, { type: 'remove', id: 'one' }, now + retentionMs);
    updateGoals(state, { type: 'expire' }, now + 2 * retentionMs);
    send(add, rename, { ...rename, seq: 3 });
    expect(state.goals).toEqual([]);
    expect(state.trash).toEqual([]);
  });

  it('removes purged step content from old versions as well as the bin', () => {
    const { state } = setup([root, step]);
    updateGoals(state, { type: 'remove', id: 'step' }, now);
    updateGoals(state, { type: 'purge', id: 'step' }, now);
    expect(JSON.stringify(state)).not.toContain(step.name);
    expect(activeTasks(state)).toEqual([root]);
  });
});

it('整组直接写入助手排期和提醒', () => {
  const {state,send} = setup();
  const event = {...add, rows:[
    {name:add.name,plan:now,planEnd:now+60000,ordered:true,note:'讲义',remind:[15,0],repeat:'daily' as const},
    {name:'练习',parent:0},
  ]};
  send(event);
  send(event);
  expect(activeTasks(state)).toHaveLength(2);
  expect(state.pending).toHaveLength(0);
  expect(activeTasks(state)[0]).toMatchObject({...event.rows[0],backlog:false});
  expect(activeTasks(state)[1]).toMatchObject({parentId:add.goalId,backlog:false});
});

it('助手可追加、移动和删除自己写入的条目并保留归属与回收站', () => {
  const { state, send } = setup();
  send(add);
  send({ ...add, action: 'append_goal', seq: 2, baseRevision: 1, goalId: add.goalId,
    rows: [{ id: 'one:a1', name: '看不到列表' }, { id: 'one:a2', name: '细项', parent: 0 }] });
  expect(activeTasks(state)).toHaveLength(3);
  expect(activeTasks(state).find(t => t.id === 'one:a1')).toMatchObject({
    name: '看不到列表', parentId: add.goalId, ownerId: 'a',
  });
  expect(activeTasks(state).find(t => t.id === 'one:a2')).toMatchObject({
    name: '细项', parentId: 'one:a1', ownerId: 'a',
  });
  send({ ...add, action: 'append_goal', seq: 3, baseRevision: 1, goalId: add.goalId,
    rows: [{ id: 'one:a3', name: '过期追加' }] });
  expect(activeTasks(state)).toHaveLength(3);
  send({ ...rename, seq: 4, baseRevision: 2, goalId: 'one:a1', name: '仍看不到列表' });
  expect(activeTasks(state).find(t => t.id === 'one:a1')?.name).toBe('仍看不到列表');
  send({ ...add, seq: 5, goalId: 'two', name: '其他目标' });
  send({ ...add, action: 'move_goal', seq: 6, goalId: 'one:a1', baseRevision: 3,
    targetGoalId: 'two', targetRevision: 1 });
  expect(activeTasks(state)).toHaveLength(4);
  expect(activeTasks(state).find(t => t.id === 'one:a1')?.parentId).toBe('two');
  expect(activeTasks(state).find(t => t.id === 'one:a2')?.parentId).toBe('one:a1');
  expect(state.goals.find(g => g.id === 'one')?.versions.at(-1)?.items).toHaveLength(1);
  send({ ...add, action: 'move_goal', seq: 7, goalId: 'one:a1', baseRevision: 3,
    targetGoalId: 'two', targetRevision: 1, peerId: 'b' });
  expect(activeTasks(state).find(t => t.id === 'one:a1')?.parentId).toBe('two');
  send({ ...add, action: 'delete_goal', seq: 8, goalId: 'one:a1', baseRevision: 2 });
  expect(activeTasks(state)).toHaveLength(2);
  expect(state.trash[0].task.id).toBe('one:a1');
  expect(state.trash[0].descendants?.map(t => t.id)).toEqual(['one:a2']);
  updateGoals(state, { type: 'restore', id: 'one:a1' }, now);
  expect(activeTasks(state)).toHaveLength(4);
  expect(activeTasks(state).find(t => t.id === 'one:a2')?.parentId).toBe('one:a1');
  send({ ...add, action: 'delete_goal', seq: 9, goalId: add.goalId, baseRevision: 4 });
  expect(activeTasks(state).some(t => t.id === add.goalId)).toBe(false);
  expect(state.trash[0].task.id).toBe(add.goalId);
  send({ ...add, action: 'rename_goal', seq: 10, baseRevision: 5, goalId: add.goalId, name: '失效修改' });
  expect(activeTasks(state).some(t => t.id === add.goalId)).toBe(false);
});

it('满额时保留助手请求，清理后可重试，恢复也受限', () => {
  const {state,send} = setup(Array.from({length:3000},(_,i)=>({...root,id:String(i)})));
  expect(()=>send(add)).toThrow('3000');
  expect(state.received.s).toBeUndefined();
  updateGoals(state,{type:'remove',id:'0'},now);
  send(add);
  expect(()=>updateGoals(state,{type:'restore',id:'0'},now)).toThrow('3000');
  expect(activeTasks(state)).toHaveLength(3000);
});

it('用户在子树内改名后移回顶层拒绝旧版本', () => {
  const {state,send} = setup([root]);
  send(add);
  const id = add.goalId;
  updateGoals(state,{type:'tree',op:'move',id,target:root.id,place:'inside'},now);
  updateGoals(state,{type:'tree',op:'edit',ids:[id],patch:{name:'我的名称'}},now);
  updateGoals(state,{type:'tree',op:'move',id,place:'active'},now);
  send(rename);
  expect(state.pending).toEqual([]);
  expect(activeTasks(state).find(t=>t.id===id)?.name).toBe('我的名称');
});

it('补时只更新原目标，手动改为无时间后旧消息无效', () => {
  const {state,send} = setup();
  send({...add, rows:[{name:add.name,missingTime:true}]});
  expect(activeTasks(state)[0]).toMatchObject({missingTime:true,backlog:false});
  const schedule = {...rename,action:'schedule_goal' as const,plan:now,planEnd:now+60000};
  send(schedule);
  expect(activeTasks(state)).toHaveLength(1);
  expect(activeTasks(state)[0]).toMatchObject({name:add.name,plan:now,missingTime:undefined});
  updateGoals(state,{type:'tree',op:'edit',ids:['one'],patch:{plan:'none',planEnd:undefined}},now);
  send({...schedule,seq:3,baseRevision:2});
  expect(activeTasks(state)[0].plan).toBe('none');
});

it('新目标拒绝无效时段，允许明确无时间', () => {
  const {state} = setup();
  const action = {type:'add' as const,id:'x',name:'新目标'};
  for (const planEnd of [undefined,now,now-60000,now+86400000])
    expect(()=>updateGoals(state,{...action,plan:now,planEnd},now)).toThrow('起止时间');
  updateGoals(state,{...action,plan:'none'},now);
  expect(activeTasks(state)[0].backlog).toBeFalsy();
});

it('本轮完成和移出分别保留完成状态和待办，重复完成不会撤销', () => {
  const { state } = setup([root, {...root,id:'other'}]);
  state.more = ['other'];
  const complete = {type:'leaveRound' as const,id:root.id,complete:true};
  updateGoals(state, complete, now);
  updateGoals(state, complete, now);
  expect(state.selected).toBe('other');
  updateGoals(state,{...complete,id:'other',complete:false},now);
  expect(state.selected).toBeNull();
  expect(activeTasks(state).map(t=>t.done)).toEqual([true,false]);
});

it('按目标统计未读并只清除已查看的一组', () => {
  const {state,send} = setup();
  send(add,rename,{...add,seq:3,goalId:'two'});
  expect(unreadGoals(state)).toHaveLength(2);
  updateGoals(state,{type:'read',id:add.goalId},now);
  expect(unreadGoals(state).map(g=>g.id)).toEqual(['two']);
});

it('助手新增和追加条目的预期字段经过规范化并保留', () => {
  const { state, send } = setup();
  send({ ...add, rows: [
    { name: '复习', expectedApps: ['Code.exe', 'code'], expectedDomains: ['https://www.Mooc.example/a', 'docs.example', 'docs.example'] },
    { name: '练习', parent: 0, expectedDomains: ['b.example', 'a.example'] },
    { name: '普通', parent: 0 },
  ] });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'],
  });
  expect(activeTasks(state).find(t => t.name === '练习')).toMatchObject({ expectedDomains: ['a.example', 'b.example'] });
  const plain = activeTasks(state).find(t => t.name === '普通')!;
  expect('expectedApps' in plain).toBe(false);
  expect('expectedDomains' in plain).toBe(false);
  send({ ...add, action: 'append_goal', seq: 2, baseRevision: 1, goalId: 'one',
    rows: [{ name: '追加', expectedApps: ['Obsidian'], expectedDomains: [] }] });
  const appended = activeTasks(state).find(t => t.name === '追加')!;
  expect(appended).toMatchObject({ ownerId: 'a', expectedApps: ['obsidian'] });
  expect('expectedDomains' in appended).toBe(false);
});

it('助手事件中的无效预期字段整批拒绝且不写入', () => {
  const { state, send } = setup();
  const before = { goals: structuredClone(state.goals), received: { ...state.received }, pending: state.pending.length };
  expect(() => send({ ...add, rows: [{ name: '坏', expectedDomains: ['not a domain'] }] })).toThrow('有效域名');
  expect(() => send({ ...add, rows: [{ name: '多', expectedDomains: Array.from({ length: 17 }, (_, i) => `s${i}.example`) }] }))
    .toThrow('有效域名');
  expect(() => send({ ...add, rows: [{ name: '坏应用', expectedApps: ['chrome'] }] })).toThrow('浏览器请填写具体网站');
  expect(() => send({ ...add, rows: [{ name: '多应用', expectedApps: Array.from({ length: 17 }, (_, i) => `app${i}`) }] }))
    .toThrow('预期应用最多 16 个');
  expect(state.goals).toEqual(before.goals);
  expect(state.received).toEqual(before.received);
  expect(state.pending).toHaveLength(before.pending);
});

it('助手只能按所有权和版本设置自己目标的预期', () => {
  const { state, send } = setup();
  send(add);
  const ev = { action: 'set_goal_expectation' as const, goalId: 'one', peerId: 'a', actor: 'Helper', name: '', at: now, seq: 2,
    baseRevision: 1, expectedApps: ['Code.exe'], expectedDomains: ['https://www.Mooc.example/a'] };
  send(ev);
  const goal = state.goals[0];
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
  expect(latest(goal)).toMatchObject({ actor: 'Helper', label: '设置预期应用与网站', unread: true });
  expect(goal.revision).toBe(2);
  const versionCount = goal.versions.length;
  send({ ...ev, seq: 3 });
  expect(goal.versions).toHaveLength(versionCount);
  expect(goal.revision).toBe(2);
  send({ ...add, action: 'append_goal', seq: 4, baseRevision: 2, goalId: 'one', rows: [{ id: 'one:s1', name: '子条目' }] });
  expect(goal.revision).toBe(3);
  send({ ...ev, goalId: 'one:s1', seq: 5, baseRevision: 3, expectedApps: ['Obsidian'], expectedDomains: ['docs.example'] });
  expect(activeTasks(state).find(t => t.id === 'one:s1')).toMatchObject({
    expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
  expect(goal.revision).toBe(4);
  const settled = structuredClone(state.goals);
  send({ ...ev, goalId: 'one:s1', seq: 6, peerId: 'b', baseRevision: 4 });
  send({ ...ev, goalId: 'one', seq: 7, baseRevision: 3, expectedApps: ['WrongApp'] });
  expect(state.goals).toEqual(settled);
  updateGoals(state, { type: 'add', id: 'user-child', parentId: 'one', name: '用户子条目' }, now);
  const withUserChild = structuredClone(state.goals);
  const currentRevision = state.goals.find(g => g.id === 'one')!.revision!;
  send({ ...ev, goalId: 'user-child', seq: 8, baseRevision: currentRevision });
  expect(state.goals).toEqual(withUserChild);
  expect(activeTasks(state).find(t => t.id === 'user-child')?.expectedApps).toBeUndefined();
});

it('设置预期采用完整替换，其他助手操作保留预期字段', () => {
  const { state, send } = setup();
  send(add);
  const ev = { action: 'set_goal_expectation' as const, goalId: 'one', peerId: 'a', actor: 'Helper', name: '', at: now };
  const revision = (id: string) => {
    const item = state.goals.find(g => g.id === id)!;
    return item.revision ?? item.versions.length;
  };
  send({ ...ev, seq: 2, baseRevision: revision('one'), expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
  send({ ...ev, seq: 3, baseRevision: revision('one'), expectedDomains: ['docs.example'] });
  let one = activeTasks(state).find(t => t.id === 'one')!;
  expect('expectedApps' in one).toBe(false);
  expect(one.expectedDomains).toEqual(['docs.example']);
  send({ ...ev, seq: 4, baseRevision: revision('one'), expectedApps: ['Obsidian'], expectedDomains: [] });
  one = activeTasks(state).find(t => t.id === 'one')!;
  expect(one.expectedApps).toEqual(['obsidian']);
  expect('expectedDomains' in one).toBe(false);
  send({ ...ev, seq: 5, baseRevision: revision('one'), expectedApps: ['Code.exe', 'Obsidian'], expectedDomains: ['docs.example'] });
  send({ ...add, action: 'rename_goal', seq: 6, baseRevision: revision('one'), name: '新名称' });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    name: '新名称', expectedApps: ['code', 'obsidian'], expectedDomains: ['docs.example'],
  });
  send({ ...add, action: 'schedule_goal', seq: 7, baseRevision: revision('one'), plan: now, planEnd: now + 60000 });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    plan: now, expectedApps: ['code', 'obsidian'], expectedDomains: ['docs.example'],
  });
  updateGoals(state, { type: 'toggle', id: 'one' }, now);
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    done: true, expectedApps: ['code', 'obsidian'], expectedDomains: ['docs.example'],
  });
  send({ ...add, seq: 8, goalId: 'two', name: '另一个目标' });
  send({ ...add, action: 'move_goal', seq: 9, goalId: 'one', baseRevision: revision('one'),
    targetGoalId: 'two', targetRevision: revision('two') });
  expect(activeTasks(state).find(t => t.id === 'one')).toMatchObject({
    parentId: 'two', ownerId: 'a', expectedApps: ['code', 'obsidian'], expectedDomains: ['docs.example'],
  });
  send({ ...ev, seq: 10, baseRevision: revision('two') });
  const cleared = activeTasks(state).find(t => t.id === 'one')!;
  expect('expectedApps' in cleared).toBe(false);
  expect('expectedDomains' in cleared).toBe(false);
});

it('完整回滚和仅恢复文字都保留当前预期', () => {
  const { state, send } = setup();
  send(add);
  const ev = { action: 'set_goal_expectation' as const, goalId: 'one', peerId: 'a', actor: 'Helper', name: '', at: now };
  send({ ...ev, seq: 2, baseRevision: 1, expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] });
  send({ ...add, action: 'rename_goal', seq: 3, baseRevision: 2, name: '新名称' });
  send({ ...ev, seq: 4, baseRevision: 3, expectedApps: ['Obsidian'], expectedDomains: ['docs.example'] });
  const goal = state.goals[0];
  updateGoals(state, { type: 'rollback', id: 'one', expected: goal.revision!, version: 1, full: true }, now);
  expect(activeTasks(state)[0]).toMatchObject({
    name: root.name, expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  });
  updateGoals(state, { type: 'rollback', id: 'one', expected: goal.revision!, version: 3, full: false }, now);
  expect(activeTasks(state)[0]).toMatchObject({
    name: '新名称', expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  });
});
