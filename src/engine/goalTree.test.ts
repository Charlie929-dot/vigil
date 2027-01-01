import { dueAlerts } from './planAlerts';
import { describe, it, expect } from 'vitest';
import { isArchivedGoal, activeTasks, latest, migrateGoals, updateGoals, type GoalAction } from './goals';
import { revealGoal, accrueCredits, goalBranches, parseList, markdown, selection } from './goalTree';

it('定位本轮步骤只展开祖先，不改变其他分支或原折叠状态', () => {
  const { s } = fixture();
  const folds = new Map([['a', true], ['b', true]]);
  expect([...revealGoal(activeTasks(s), 'd', folds)]).toEqual([['a', false], ['b', true], ['c', false]]);
  expect(folds.get('a')).toBe(true);
});

function fixture() {
  const s = migrateGoals([], 1);
  const run = (a: GoalAction) => updateGoals(s, a, 10);
  const add = (id: string, parentId?: string) => run({ type: 'add', id, name: id, parentId });
  add('a');
  add('b');
  add('c', 'a');
  add('e', 'c');
  add('d', 'c');
  const find = (id: string) => activeTasks(s).find((t) => t.id === id)!;
  return { s, run, find };
}
describe('目标树', () => {
  it('普通步骤整批置顶，新增和拆分均不改变自由专注或手动多选', () => {
    const { s, run } = fixture();
    expect(selection(s).chosen).toEqual([]);
    run({ type: 'tree', op: 'pick', id: 'a' });
    run({ type: 'tree', op: 'pick', id: 'b' });
    run({ type: 'split', parentId: 'c', names: ['甲', '乙'], ordered: false });
    run({ type: 'add', parentId: 'c', id: 'new', name: '新步骤' });
    expect(activeTasks(s).filter(t => t.parentId === 'c').map(t => t.name)).toEqual(['新步骤', '甲', '乙', 'd', 'e']);
    expect(s.selected).toBe('a');
    expect(s.more).toEqual(['b']);
  });
  it('批量折叠只覆盖当前树的分支，收起时仍统计深层步骤', () => {
    const { find } = fixture();
    const root = { ...find('a'), folded: true };
    const result = goalBranches([root], new Map([
      ['a', [find('c')]], ['c', [{ ...find('d'), done: true }, find('e')]], ['b', [find('d')]],
    ]));
    expect([...result.branches]).toEqual(['a', 'c']);
    expect(result.progress.get('a')).toBe('1/3');
    expect(goalBranches([], new Map()).branches.size).toBe(0);
  });
  it('整树完成自动归档，重载后仍能撤销并保留先前完成的步骤', () => {
    const { s, run, find } = fixture();
    run({ type: 'toggle', id: 'd' });
    expect(s.goals.filter(isArchivedGoal)).toHaveLength(0);
    run({ type: 'toggle', id: 'a' });
    expect(structuredClone(s).goals.filter(isArchivedGoal).map(g => g.id)).toEqual(['a']);
    expect(selection(s).ids).not.toContain('a');
    expect(s.trash).toHaveLength(0);
    run({ type: 'reopen', id: 'a' });
    expect(find('d').done).toBe(true);
    expect(find('e').done).toBe(false);
    run({ type: 'toggle', id: 'e' });
    expect(s.goals.filter(isArchivedGoal)).toHaveLength(1);
    run({ type: 'reopen', id: 'a' });
    expect(find('a').done).toBe(false);
  });
  it('旧数据完成项跨过回收站期限仍可重开，不修改备注', () => {
    const { find } = fixture();
    const state = migrateGoals([{ ...find('b'), done: true, note: '复习' }], 1);
    const now = 31 * 86400000;
    updateGoals(state, { type: 'expire' }, now);
    expect(isArchivedGoal(state.goals[0])).toBe(true);
    updateGoals(state, { type: 'reopen', id: 'b' }, now);
    expect(activeTasks(state)[0]).toMatchObject({ done: false, note: '复习' });
    updateGoals(state, { type: 'reopen', id: 'b' }, now);
    expect(state.goals[0].versions).toHaveLength(2);
  });
  it('待安排步骤、重复日程、已删除目标不进入归档', () => {
    const { s, run } = fixture();
    run({ type: 'add', id: 'f', name: '待定', parentId: 'a', requirePlan: true });
    run({ type: 'toggle', id: 'a' });
    run({ type: 'tree', op: 'edit', ids: ['b'], patch: { plan: 1, repeat: 'daily' } });
    run({ type: 'toggle', id: 'b' });
    expect(s.goals.some(isArchivedGoal)).toBe(false);
    run({ type: 'remove', id: 'b' });
    expect(s.goals.some(isArchivedGoal)).toBe(false);
  });
  it('未定只出现一次，切到排期时保留整棵树的位置，确认后再生效', () => {
    const { s, run, find } = fixture();
    run({ type: 'add', id: 'new', name: '安排', requirePlan: true });
    run({ type: 'split', parentId: 'new', names: ['子任务'], ordered: false, requirePlan: true });
    const child = activeTasks(s).find((t) => t.parentId === 'new')!;
    function setPlan(id: string, plan: 'none' | 'unscheduled') {
      run({ type: 'tree', op: 'edit', ids: [id], patch: { plan } });
    }
    setPlan(child.id, 'none');
    setPlan('new', 'none');
    expect(find('new').plan).toBe('none');
    expect(find(child.id).backlog).toBe(false);
    setPlan('new', 'unscheduled');
    expect(find('new')).toMatchObject({ plan: 'unscheduled', backlog: true, linked: true });
    expect(find(child.id).backlog).toBe(true);
    run({ type: 'tree', op: 'move', id: 'new', place: 'inside', target: 'a' });
    expect(find('new').backlog).toBe(true);
    setPlan('new', 'none');
    expect(find('new')).toMatchObject({ plan: 'none', backlog: false, parentId: 'a' });
    expect(find(child.id).backlog).toBe(false);
  });

  it('新增和拆解逐项确认排期，子任务不得抢先生效', () => {
    const { run, find, s } = fixture();
    run({ type: 'add', id: 'p', name: '新计划', requirePlan: true });
    run({ type: 'split', parentId: 'p', names: ['一', '二'], ordered: false, requirePlan: true });
    const [a, b] = activeTasks(s).filter((t) => t.parentId === 'p');
    run({ type: 'tree', op: 'pick', id: 'p' });
    expect(s.selected).not.toBe('p');
    run({ type: 'tree', op: 'edit', ids: [a.id], patch: { plan: 'none' } });
    expect(find(a.id).backlog).toBe(true);
    run({ type: 'tree', op: 'edit', ids: ['p'], patch: { plan: 123456 } });
    expect(find('p').backlog).toBe(false);
    expect(find(a.id).backlog).toBe(false);
    expect(find(b.id).backlog).toBe(true);
  });
  it('批量拆解只记录一个版本，不改变专注选择，失败时整批不写入', () => {
    const { s, run, find } = fixture();
    const goal = s.goals.find((g) => g.id === 'a')!;
    const before = goal.versions.length;
    const selected = s.selected;
    const split = (names: string[]) => run({ type: 'split', parentId: 'c', names, ordered: true });
    split(['甲', ' 乙 ']);
    expect(goal.versions).toHaveLength(before + 1);
    expect(find('c').ordered).toBe(true);
    expect(s.selected).toBe(selected);
    expect(
      activeTasks(s)
        .filter((t) => t.parentId === 'c')
        .map((t) => t.name),
    ).toEqual(['d', 'e', '甲', '乙']);
    const snapshot = structuredClone(s);
    expect(() => split(['丙', ' '])).toThrow();
    expect(() => split(Array(301).fill('甲'))).toThrow();
    expect(s).toEqual(snapshot);
  });
  it('待安排拆解出的各项均待定', () => {
    const { s, run } = fixture();
    run({ type: 'tree', op: 'import', text: '草稿' });
    const parentId = activeTasks(s)[0].id;
    run({ type: 'split', parentId, names: ['一', '二'], ordered: false });
    const children = activeTasks(s).filter((t) => t.parentId === parentId);
    expect(children).toHaveLength(2);
    expect(children.every((t) => t.backlog && t.plan === 'pending')).toBe(true);
  });
  it('单独修改备注、名称或时间保留其他字段和子树', () => {
    const { run, find } = fixture();
    const edit = (patch: Partial<Pick<ReturnType<typeof find>, 'name' | 'note' | 'plan' | 'remind'>>) =>
      run({ type: 'tree', op: 'edit', ids: ['c'], patch });
    edit({ plan: 50000, remind: 5 });
    edit({ note: '待核对' });
    edit({ name: '更新计划' });
    expect(find('c')).toMatchObject({ plan: 50000, remind: 5, note: '待核对', name: '更新计划' });
    edit({ plan: 'none', remind: -1 });
    expect(find('c').note).toBe('待核对');
    expect(find('d').parentId).toBe('c');
  });
  it('编辑预期字段时校验规范化，清空删除字段，其他编辑和移动保留', () => {
    const { s, run, find } = fixture();
    const edit = (patch: { name?: string; expectedApps?: string[]; expectedDomains?: string[] }) =>
      updateGoals(s, { type: 'tree', op: 'edit', ids: ['c'], patch }, 10, 'assistant');
    edit({ expectedApps: ['Code.exe'], expectedDomains: ['https://www.Mooc.example/a', 'docs.example', 'docs.example'] });
    expect(find('c')).toMatchObject({ expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'] });
    edit({ name: '改名' });
    expect(find('c')).toMatchObject({
      name: '改名', expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'],
    });
    const snapshot = structuredClone(s);
    expect(() => edit({ expectedDomains: ['not a domain'] })).toThrow('有效域名');
    expect(() => edit({ expectedDomains: 'mooc.example' as never })).toThrow('有效域名');
    expect(() => edit({ expectedDomains: Array.from({ length: 17 }, (_, i) => `site${i}.example`) })).toThrow('有效域名');
    expect(() => edit({ expectedApps: ['chrome'] })).toThrow('浏览器请填写具体网站');
    expect(() => edit({ expectedApps: Array.from({ length: 17 }, (_, i) => `app${i}`) })).toThrow('预期应用最多 16 个');
    expect(s).toEqual(snapshot);
    run({ type: 'tree', op: 'move', id: 'c', target: 'b', place: 'inside' });
    expect(find('c')).toMatchObject({
      parentId: 'b', expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'],
    });
    edit({ expectedDomains: [] });
    expect('expectedDomains' in find('c')).toBe(false);
    expect(find('c').expectedApps).toEqual(['code']);
    edit({ expectedApps: [] });
    expect('expectedApps' in find('c')).toBe(false);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['c'], patch: { expectedAppGroupId: 'study' } as never }, 10, 'assistant');
    expect('expectedAppGroupId' in find('c')).toBe(false);
    run({ type: 'tree', op: 'edit', ids: ['c'], patch: { expectedAppGroupId: 'study' } as never });
    expect('expectedAppGroupId' in find('c')).toBe(false);
  });
  it('普通编辑和批量编辑不能写入或清空预期，拆解不继承预期', () => {
    const { s, run, find } = fixture();
    const patch = { expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] };
    expect(() => run({ type: 'tree', op: 'edit', ids: ['a'], patch })).toThrow('仅授权助手');
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch }, 10, 'assistant');
    expect(() => run({ type: 'tree', op: 'batchEdit', edits: [
      { ids: ['a'], patch: { name: '改名' } },
      { ids: ['a'], patch: { expectedDomains: [] } },
    ] })).toThrow('仅授权助手');
    expect(find('a')).toMatchObject({ name: 'a', expectedApps: ['code'], expectedDomains: ['mooc.example'] });
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { expectedAppGroupId: 'study' } as never }, 10, 'assistant');
    expect('expectedAppGroupId' in find('a')).toBe(false);
    run({ type: 'split', parentId: 'a', names: ['子一'], ordered: false });
    const child = activeTasks(s).find((t) => t.parentId === 'a' && t.name === '子一')!;
    expect('expectedApps' in child).toBe(false);
    expect('expectedDomains' in child).toBe(false);
  });
  it('批量勾选可撤销，逐个完成不清空', () => {
    const { s, run, find } = fixture();
    const toggle = (id: string) => run({ type: 'toggle', id });
    toggle('d');
    toggle('a');
    expect(find('e').done).toBe(true);
    toggle('a');
    expect(find('d').done).toBe(true);
    expect(find('e').done).toBe(false);
    toggle('e');
    const snapshot = structuredClone(s);
    toggle('a');
    expect(s).toEqual(snapshot);
  });
  it('Markdown 多根、嵌套、勾选往返与导入边界', () => {
    const [a, b] = parseList('A\n  1. [x] B\n  2. C\nD', 1);
    expect(b[0].name).toBe('D');
    expect(a[0].ordered).toBe(true);
    expect(parseList(markdown(a, a[0]), 2)[0][1].done).toBe(true);
    expect(() => parseList('X\n'.repeat(301), 1)).toThrow();
  });
  it('拖到展开树后方保持同级，移回原位不新增历史', () => {
    const { s, run, find } = fixture();
    const move = (id: string, target: string, place: 'before' | 'after' | 'inside') =>
      run({ type: 'tree', op: 'move', id, target, place });
    move('b', 'c', 'after');
    expect(activeTasks(s).map((t) => t.id)).toEqual(['a', 'c', 'd', 'e', 'b']);
    expect(find('b').parentId).toBe('a');
    const snapshot = structuredClone(s);
    move('b', 'c', 'after');
    expect(s).toEqual(snapshot);
    move('b', 'c', 'before');
    expect(activeTasks(s).map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    run({ type: 'tree', op: 'edit', ids: ['c'], patch: { folded: true } });
    move('b', 'c', 'inside');
    expect(find('c').folded).toBe(false);
    expect(find('b').parentId).toBe('c');
    expect(activeTasks(s).at(-1)?.id).toBe('b');
  });
  it('落点丢失不把子任务提升到顶层', () => {
    const { run, s } = fixture();
    const before = structuredClone(s);
    expect(() => run({ type: 'tree', op: 'move', id: 'c', place: 'before' })).toThrow('位置已变化');
    expect(() => run({ type: 'tree', op: 'move', id: 'c', place: 'after', target: 'missing' })).toThrow(
      '位置已变化',
    );
    expect(s).toEqual(before);
  });
  it('先关联后就绪，拖回取消生效，禁止循环', () => {
    const { s, run, find } = fixture();
    run({ type: 'tree', op: 'import', text: '待办' });
    const id = activeTasks(s)[0].id;
    run({ type: 'tree', op: 'move', id, target: 'a', place: 'inside' });
    expect(find(id).backlog).toBe(true);
    run({ type: 'tree', op: 'edit', ids: [id], patch: { plan: 'none' } });
    expect(find(id).backlog).toBe(false);
    run({ type: 'tree', op: 'move', id, place: 'backlog' });
    expect(find(id).parentId).toBeUndefined();
    expect(find(id).plan).toBe('none');
    expect(() => run({ type: 'tree', op: 'move', id: 'a', target: 'd', place: 'inside' })).toThrow();
  });
  it('跨树移动不改写历史，重叠祖先只计一次', () => {
    const { s, run } = fixture();
    run({ type: 'tree', op: 'pick', id: 'd' });
    const { ids, name } = selection(s);
    expect(ids.filter((id) => id === 'a')).toHaveLength(1);
    run({ type: 'tree', op: 'round', seconds: 1500, ids, name });
    run({ type: 'tree', op: 'move', id: 'c', target: 'b', place: 'inside' });
    expect(s.rounds![0].ids).toContain('a');
    expect(s.totals?.get('a')).toBe(1500);
    expect(s.totals?.get('b')).toBeUndefined();
    expect(selection(s).ids).toContain('b');
  });
  it('删除后的跨树回滚不能复活重复节点，永久删除覆盖旧树', () => {
    const { s, run } = fixture();
    const a = s.goals.find((g) => g.id === 'a')!;
    run({ type: 'tree', op: 'move', id: 'c', target: 'b', place: 'inside' });
    run({ type: 'remove', id: 'b' });
    expect(() => run({ type: 'rollback', id: 'a', full: true, version: 3, expected: a.revision! })).toThrow();
    run({ type: 'restore', id: 'b' });
    run({ type: 'remove', id: 'c' });
    run({ type: 'purge', id: 'c' });
    expect(a.versions.some((v) => v.items.some((t) => t.id === 'd'))).toBe(false);
  });
  it('历史轮换后拒绝旧预览', () => {
    const { s, run } = fixture();
    const g = s.goals[0];
    for (let i = 0; i < 251; i++) run({ type: 'toggle', id: g.id });
    expect(g.versions.length).toBe(250);
    expect(latest(g).items[0].done).toBe(true);
    expect(() => run({ type: 'rollback', id: g.id, expected: 250, version: 0, full: true })).toThrow();
  });
});

it('助手原目标移到手写父项后不能再通过旧接口修改，即使版本正确', () => {
  const { s, run, find } = fixture();
  const event = {
    action: 'add_goal' as const,
    seq: 1,
    peerId: 'p',
    name: '原名',
    goalId: 'external',
    actor: '助手',
    at: 10,
  };
  run({ type: 'receive', batch: { stream: 'one', events: [event] } });
  run({ type: 'tree', op: 'move', id: 'external', target: 'a', place: 'inside' });
  const rename = { ...event, action: 'rename_goal' as const, seq: 2, name: '新名字' };
  run({ type: 'receive', batch: { stream: 'one', events: [rename] } });
  expect(find('external').name).toBe('原名');
  expect(s.pending.length).toBe(0);
  const baseRevision = s.goals.find(g => g.id === 'a')!.revision!;
  run({ type:'receive', batch:{stream:'one',events:[{...rename,seq:3,baseRevision}]} });
  expect(find('external').name).toBe('原名');
  expect(find('a').name).toBe('a');
});

describe('重复日程按次完成', () => {
  const start = +new Date(2026, 0, 31, 9);
  const next = +new Date(2026, 2, 31, 9);
  const toggle = {type:'toggle', id:'b'} as const;
  const plan: Extract<GoalAction,{op:'edit'}> = {type:'tree', op:'edit', ids:['b'], patch:{
    plan:start, planEnd:start+60000, repeat:'monthly', remind:[0,45,1440],
  }};
  it('只忽略本次，跨月保留提前提醒、首次时间和撤销范围', () => {
    const {s, find} = fixture();
    updateGoals(s, plan, start);
    updateGoals(s, toggle, start);
    expect(find('b').done).toBe(true);
    expect(dueAlerts([find('b')],{},start)[0]).toBeUndefined();
    expect(dueAlerts([find('b')],{},next-86400000)[0]?.task.plan).toBe(next);
    updateGoals(s, {type:'expire'}, next-3600000);
    expect(find('b')).toMatchObject({done:false, completedOccurrences:[start], ...plan.patch});
    updateGoals(s,toggle,next);
    expect(find('b').completedOccurrences).toEqual([start,next]);
    updateGoals(s,toggle,next);
    expect(find('b').completedOccurrences).toEqual([start]);
    expect(dueAlerts([find('b')],{},next)[0]?.task.plan).toBe(next);
  });
  it('旧版完成记录只对应完成当天，重启后不会反复迁移', () => {
    const {s,find} = fixture();
    updateGoals(s,plan,start);
    updateGoals(s,toggle,start);
    delete find('b').completedOccurrences;
    updateGoals(s,{type:'expire'},next);
    expect(find('b')).toMatchObject({done:false,completedOccurrences:[start]});
    const count = s.goals[1].versions.length;
    updateGoals(s,{type:'expire'},next);
    expect(s.goals[1].versions).toHaveLength(count);
  });
  it('重复父目标下的普通步骤也在下一轮重新开启', () => {
    const {s,find} = fixture();
    updateGoals(s,{type:'tree',op:'edit',ids:['d','e'],patch:{plan:start}},start);
    updateGoals(s,{...plan,ids:['a']},start);
    updateGoals(s,{type:'toggle',id:'a'},start);
    expect(find('d').done).toBe(true);
    updateGoals(s,{type:'expire'},next);
    for (const id of ['a','c','d','e']) expect(find(id).done).toBe(false);
  });
});

it('分段记录中途退出、自由专注和重新加入，父目标不重复计时', () => {
  const {s,run} = fixture();
  const credits = new Map<string, number>();
  accrueCredits(credits, ['a','c','a'], 15);
  accrueCredits(credits, [], 20);
  accrueCredits(credits, ['a','b'], 25);
  run({type:'tree',op:'round',name:'本轮',seconds:60,ids:[...credits.keys()],credits});
  expect([...s.totals!]).toEqual([['a',40],['c',15],['b',25]]);
  expect(s.rounds?.[0].seconds).toBe(60);
});


it('整批加入今日保留层级、顺序和勾选，按子项计算进度', () => {
  const s = migrateGoals([], 1);
  updateGoals(s, { type: 'tree', op: 'import', destination: 'today',
    text: '- 发布\n  1. [x] 设计\n  2. 测试\n- [x] 回信' }, 2);
  const [root, design, test, reply] = activeTasks(s);
  expect(root).toMatchObject({ name: '发布', ordered: true, done: false });
  expect(design).toMatchObject({ parentId: root.id, done: true });
  expect(test).toMatchObject({ parentId: root.id, done: false });
  expect(reply.done).toBe(true);
  expect(activeTasks(s).every(t => !t.backlog && t.plan === 'none')).toBe(true);
  expect(s.goals.map(isArchivedGoal)).toEqual([false, true]);
});

it('超限导入不写入部分目标，未指定去向仍进待安排', () => {
  const s = migrateGoals([], 1);
  expect(() => updateGoals(s, { type: 'tree', op: 'import', destination: 'today',
    text: '一项\n'.repeat(301) }, 2)).toThrow('300');
  expect(s.goals).toHaveLength(0);
  updateGoals(s, { type: 'tree', op: 'import', text: '以后做' }, 3);
  expect(activeTasks(s)[0]).toMatchObject({ backlog: true, plan: 'pending' });
});

it('多行仅根节点排期，拆解保留父项和本轮', () => {
  const { run, s, find } = fixture();
  run({ type: 'select', id: 'a' });
  run({ type: 'add', id: 'extra', name: '临时' });
  expect(s.selected).toBe('a');
  run({ type: 'tree', op: 'import', destination: 'today', text: '早课\n  听力\n晚课', plan: 100, planEnd: 200 });
  const tasks = activeTasks(s);
  expect(tasks.filter(t => t.plan === 100).map(t => t.name)).toEqual(['早课', '晚课']);
  run({ type: 'tree', op: 'import', parentId: 'a', text: '英语\n  - [x] 章测' });
  const child = activeTasks(s).find(t => t.name === '英语')!;
  expect(child.parentId).toBe('a');
  expect(find('a').folded).toBe(false);
  expect(activeTasks(s).find(t => t.name === '章测')).toMatchObject({ parentId: child.id, done: true });
});

it('撤销清单只移除本批，后续有编辑时整批拒绝', () => {
  const { run, s } = fixture();
  const batch = {type:'tree',op:'import',text:'A\nB',destination:'today',token:'batch'} as const;
  run(batch);
  run({type:'undoCapture',token:'batch'});
  expect(activeTasks(s).map(t => t.name)).not.toContain('A');
  run(batch);
  run({type:'tree',op:'edit',ids:[s.goals[1].id],patch:{name:'changed'}});
  expect(() => run({type:'undoCapture',token:'batch'})).toThrow('变化');
  expect(activeTasks(s).map(t => t.name)).toContain('A');
});

it('batchEdit 一次原子更新同一目标树内的父子不同排期且只新增一条版本记录', () => {
  const { run, s, find } = fixture();
  const goalA = s.goals.find(g => g.id === 'a')!;
  const beforeVersions = goalA.versions.length;
  const t1 = +new Date(2026, 11, 26, 9, 0);
  const t2 = +new Date(2026, 11, 26, 9, 30);
  const t3 = +new Date(2026, 11, 26, 10, 0);
  run({
    type: 'tree',
    op: 'batchEdit',
    edits: [
      { ids: ['a'], patch: { plan: t1, planEnd: t3, remind: [15] } },
      { ids: ['c'], patch: { plan: t1, planEnd: t2, remind: [] } },
      { ids: ['d'], patch: { plan: t2, planEnd: t3, remind: [] } },
    ],
  });
  expect(find('a')).toMatchObject({ plan: t1, planEnd: t3, remind: [15] });
  expect(find('c')).toMatchObject({ plan: t1, planEnd: t2, remind: [] });
  expect(find('d')).toMatchObject({ plan: t2, planEnd: t3, remind: [] });
  expect(goalA.versions.length).toBe(beforeVersions + 1);
});
it('长任务取开头作标题，保留原文，改名不影响备注，超限不写入', () => {
  const { s, run } = fixture();
  const text = '  项目复盘：核对本周进度并整理计划。\n' + '甲'.repeat(600);
  const save = (value: string) => run({ type: 'tree', op: 'import', single: true,
    destination: 'today', text: value });
  expect(() => save('甲'.repeat(2001))).toThrow('2000');
  save(text);
  const goal = activeTasks(s).find(t => t.note === text)!;
  expect(goal.name).toBe('项目复盘：核对本周进度并…');
  run({ type: 'tree', op: 'edit', ids: [goal.id], patch: { name: '复盘' } });
  expect(activeTasks(s).find(t => t.id === goal.id)).toMatchObject({ name: '复盘', note: text });
  run({ type: 'split', parentId: 'a', names: ['准备', text], ordered: false });
  expect(activeTasks(s).find(t => t.parentId === 'a' && t.note === text)?.name).toBe(goal.name);
  expect(parseList('甲'.repeat(80) + '\n' + '乙'.repeat(81), 1).map(group => group[0].note))
    .toEqual([undefined, '乙'.repeat(81)]);
});

describe('协作备注附件与遗留备注迁移', () => {
  const att1 = { id: 'att-1', name: 'spec.pdf', kind: 'file' as const };
  const att2 = { id: 'att-2', name: 'shot.png', kind: 'screenshot' as const };

  it('支持纯附件备注、文字+附件备注、去重校验及空附件省略', () => {
    const { run, find } = fixture();
    // Empty text without attachments is rejected
    expect(() => run({ type: 'tree', op: 'collabNote', id: 'a', text: '   ' })).toThrow('1–2000');
    expect(() => run({ type: 'tree', op: 'collabNote', id: 'a', text: '', attachments: [] })).toThrow('1–2000');
    // Text > 2000 is rejected even with attachments
    expect(() => run({ type: 'tree', op: 'collabNote', id: 'a', text: 'x'.repeat(2001), attachments: [att1] })).toThrow('1–2000');

    // Empty text with valid attachment succeeds
    run({ type: 'tree', op: 'collabNote', id: 'a', text: '  ', attachments: [att1, att1] });
    expect(find('a').collabNotes).toHaveLength(1);
    expect(find('a').collabNotes?.[0]).toMatchObject({ text: '', attachments: [att1] });

    // Non-empty text with empty attachments omits the attachments property
    run({ type: 'tree', op: 'collabNote', id: 'a', text: '纯文字', attachments: [] });
    const plain = find('a').collabNotes?.[1]!;
    expect(plain.text).toBe('纯文字');
    expect('attachments' in plain).toBe(false);
  });

  it('editCollabNote 支持更新/保留/清空附件，无变化不新增版本', () => {
    const { s, run, find } = fixture();
    const goalA = s.goals.find(g => g.id === 'a')!;
    run({ type: 'tree', op: 'collabNote', id: 'a', text: '初稿', attachments: [att1] });
    const noteId = find('a').collabNotes![0].id;
    const revAfterAdd = goalA.versions.length;

    // No-op edit (same text & same attachments) does not add a version
    run({ type: 'tree', op: 'editCollabNote', id: 'a', noteId, text: '初稿', attachments: [att1] });
    expect(goalA.versions.length).toBe(revAfterAdd);

    // Omitting attachments preserves existing attachments, even when clearing text
    run({ type: 'tree', op: 'editCollabNote', id: 'a', noteId, text: '' });
    expect(find('a').collabNotes![0]).toMatchObject({ text: '', attachments: [att1] });
    expect(goalA.versions.length).toBe(revAfterAdd + 1);

    // Clearing both text and attachments is rejected
    expect(() => run({ type: 'tree', op: 'editCollabNote', id: 'a', noteId, text: '', attachments: [] })).toThrow('1–2000');

    // Updating attachments only records a version
    run({ type: 'tree', op: 'editCollabNote', id: 'a', noteId, text: '', attachments: [att1, att2] });
    expect(find('a').collabNotes![0].attachments).toEqual([att1, att2]);

    // Clearing attachments with non-empty text omits the attachments property
    run({ type: 'tree', op: 'editCollabNote', id: 'a', noteId, text: '仅留文字', attachments: [] });
    const updated = find('a').collabNotes![0];
    expect(updated.text).toBe('仅留文字');
    expect('attachments' in updated).toBe(false);
  });

  it('clearLegacyNote 在同一版本内原子清空旧 note 并前置为带附件的协作备注', () => {
    const { s, run, find } = fixture();
    run({ type: 'tree', op: 'edit', ids: ['a'], patch: { note: '历史备注' } });
    run({ type: 'tree', op: 'collabNote', id: 'a', text: '后续跟进' });
    const goalA = s.goals.find(g => g.id === 'a')!;
    const beforeVersions = goalA.versions.length;

    run({
      type: 'tree',
      op: 'collabNote',
      id: 'a',
      text: '历史备注（已补图）',
      attachments: [att2],
      clearLegacyNote: true,
    });

    expect(goalA.versions.length).toBe(beforeVersions + 1);
    expect(latest(goalA).label).toBe('编辑备注');
    expect('note' in find('a')).toBe(false);
    expect(find('a').collabNotes?.map(n => ({ text: n.text, attachments: n.attachments }))).toEqual([
      { text: '历史备注（已补图）', attachments: [att2] },
      { text: '后续跟进', attachments: undefined },
    ]);
  });
});
