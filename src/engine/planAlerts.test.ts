import { expect, it } from 'vitest';
import { dueAlerts, groupDueAlerts, reminderMinutes, occurrence } from './planAlerts';

const task = { id: 'a', name: '计划', done: false, estimatedRounds: 1, completedRounds: 0,
  createdAt: 0, plan: 3600000, remind: [0, 5, 15] };

it('兼容旧提醒，去重并过滤无效值', () => {
  expect(reminderMinutes(5)).toEqual([5]);
  expect(reminderMinutes([0, 5, 5, 0.5, 525601, NaN, -1])).toEqual([5, 0]);
  expect(reminderMinutes(-1)).toEqual([]);
  expect(dueAlerts([{ ...task, remind: [] }], {}, task.plan)[0]).toBeUndefined();
});

it('忽略和稍后提醒互相独立，未到时间、已完成和待安排目标不触发', () => {
  expect(dueAlerts([task], {}, 2699999)[0]).toBeUndefined();
  expect(dueAlerts([task], {}, 2700000)[0]?.minutes).toBe(15);
  const alerts = { 'a:3600000:15': -1, 'a:3600000:5': 3700000 };
  expect(dueAlerts([task], alerts, task.plan)[0]?.minutes).toBe(0);
  expect(dueAlerts([task], { ...alerts, 'a:3600000:0': -1 }, 3700000)[0]?.minutes).toBe(5);
  expect(dueAlerts([{ ...task, done: true }, { ...task, backlog: true }], {}, task.plan)[0]).toBeUndefined();
});

it('支持自定义分钟、去重和数量限制', () => {
  expect(reminderMinutes([45, 99, 45, 1440, 525600])).toEqual([525600, 1440, 99, 45]);
  expect(reminderMinutes(Array.from({length:20}, (_,i)=>i))).toHaveLength(12);
});

it('按每次日程独立忽略，跨天提前提醒只补最近一次', () => {
  const start = +new Date(2026, 1, 1, 9);
  const next = +new Date(2026, 1, 2, 9);
  const daily = {...task, plan:start, repeat:'daily' as const, remind:[720]};
  const now = +new Date(2026, 1, 1, 21);
  expect(dueAlerts([daily], {}, now)[0]?.task.plan).toBe(next);
  expect(dueAlerts([daily], {['a:'+next+':720']:-1}, now)[0]).toBeUndefined();
  expect(dueAlerts([{...daily,done:true}], {}, now)[0]).toBeUndefined();
});

it('跳过缺失的月末、闰日，按农历匹配春节', () => {
  expect(occurrence(new Date(2026,0,31),new Date(2026,1,28),'monthly')).toBeUndefined();
  expect(occurrence(new Date(2024,1,29),new Date(2025,2,1),'yearly')).toBeUndefined();
  expect(occurrence(new Date(2025,0,29,8),new Date(2026,1,17),'lunar')).toBe(+new Date(2026,1,17,8));
});

it('按周一计算隔周多选，跳过未选的起始日，结束后保留历史并停止提醒', () => {
  const start = new Date(2026,11,22,9);
  const t = {...task, plan:+start,repeat:'weekly' as const,repeatRule:{days:[1,3],weeks:2}};
  expect(occurrence(start,start,t.repeat,t)).toBeUndefined();
  expect(occurrence(start,new Date(2026,11,28),t.repeat,t)).toBeUndefined();
  expect(occurrence(start,new Date(2027,0,4),t.repeat,t)).toBe(+new Date(2027,0,4,9));
  const ended = {...t,repeatUntil:+new Date(2026,11,24)};
  expect(occurrence(start,new Date(2026,11,23),t.repeat,ended)).toBeDefined();
  expect(occurrence(start,new Date(2027,0,4),t.repeat,ended)).toBeUndefined();
  expect(dueAlerts([ended],{},+new Date(2027,0,4,9))[0]).toBeUndefined();
});
it('每月多选，二月跳过31号', () => {
  const t = {...task,plan:+new Date(2026,0,1,9),repeat:'monthly' as const,repeatRule:{days:[15,31],weeks:1}};
  expect(dueAlerts([t],{},+new Date(2026,1,28))[0]?.task.plan).toBe(+new Date(2026,1,15,9));
});

it('限定次数按实际日期计数，截止日包含当天，提前完成后结束仍保留完成记录', () => {
  const start = new Date(2026,0,31,9);
  const t = {...task, plan:+start,repeat:'monthly' as const,repeatLimit:2};
  const march = new Date(2026,2,31,9);
  expect(occurrence(start,march,t.repeat,t)).toBe(+march);
  expect(occurrence(start,new Date(2026,4,31),t.repeat,t)).toBeUndefined();
  const until = {...t,repeatLimit:'2026-03-31'};
  expect(dueAlerts([until],{},+march)[0]?.task.plan).toBe(+march);
  expect(occurrence(start,march,t.repeat,{...until,repeatUntil:+march-1000,completedOccurrences:[+march]})).toBe(+march);
  expect(occurrence(start,march,t.repeat,{...until,repeatLimit:'2026-03-30'})).toBeUndefined();
});

it('查询闰月计划只计算到查询日，短查询不污染后续次数限制', () => {
  const start = new Date(2025, 6, 25);
  expect(occurrence(start, start, 'lunar', {repeatLimit:366})).toBe(+start);
  const rule = {repeatLimit:2};
  expect(occurrence(start, start, 'daily', rule)).toBe(+start);
  expect(occurrence(start, new Date(2025, 6, 27), 'daily', rule)).toBeUndefined();
});

it('同一任务多个到期提前点合并为最新一条并带上全部待消除 id', () => {
  const list = dueAlerts([task], {}, task.plan);
  expect(list).toHaveLength(1);
  expect(list[0].minutes).toBe(0);
  expect(list[0].id).toBe('a:3600000:0');
  expect(list[0].dismissIds).toEqual(['a:3600000:15', 'a:3600000:5', 'a:3600000:0']);
});

it('多条到期提醒按时间升序返回并按父子树归组', () => {
  const parent = { ...task, id: 'p', name: '写报告', plan: 3600000, remind: [0] };
  const child = { ...task, id: 'c', parentId: 'p', name: '整理数据', plan: 3600000, remind: [0] };
  const grand = { ...task, id: 'g', parentId: 'c', name: '核对表格', plan: 3660000, remind: [0] };
  const soloParent = { ...task, id: 'sp', name: '运动', plan: undefined, remind: [] };
  const soloChild = { ...task, id: 'sc', parentId: 'sp', name: '拉伸', plan: 3630000, remind: [0] };
  const all = [parent, child, grand, soloParent, soloChild];

  const list = dueAlerts(all, {}, 3700000);
  expect(list.map(item => item.task.id)).toEqual(['p', 'c', 'sc', 'g']);

  const groups = groupDueAlerts(all, list);
  expect(groups).toHaveLength(2);
  expect(groups[0].rootId).toBe('p');
  expect(groups[0].primary.task.id).toBe('p');
  expect(groups[0].children.map(item => item.task.id)).toEqual(['c', 'g']);
  expect(groups[0].dismissIds).toEqual(['p:3600000:0', 'c:3600000:0', 'g:3660000:0']);
  expect(groups[1].rootId).toBe('sc');
  expect(groups[1].ancestorNames).toEqual(['运动']);
  expect(groups[1].children).toEqual([]);
});
