import type { FocusTask } from '../types';
import type { Goal, GoalState } from './goals';
import { goalDiff } from './goalDiff';
import { localDay } from './goalDays';
import { alarmLabel, periods, reminderMinutes } from './planAlerts';

export type AttachmentChange = {at:number; actorId?:string; text:string};
const day = 86400000;
const stamp = (at:number) => localDay(at)+' '+new Date(at).toTimeString().slice(0,8);
const timing = (t:FocusTask) => t.missingTime ? '待补时间' : typeof t.plan === 'number'
  ? stamp(t.plan)+(t.planEnd ? ' 至 '+stamp(t.planEnd) : '') : t.plannedDay || '未定时间';

function path(task:FocusTask, rows:Map<string,FocusTask>) {
  const names = [task.name];
  let parent = task.parentId;
  const seen = new Set([task.id]);
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const item = rows.get(parent);
    if (!item) break;
    names.push(item.name);
    parent = item.parentId;
  }
  return names.reverse().join(' / ');
}

function* differences(before:FocusTask[],after:FocusTask[]) {
  const old = new Map(before.map(t=>[t.id,t]));
  const next = new Map(after.map(t=>[t.id,t]));
  for (const t of before) if (!next.has(t.id)) yield '移出或删除 · '+path(t,old);
  for (const t of after) {
    const prev = old.get(t.id);
    const fields:string[] = [];
    if (!prev) fields.push('新增或移入', t.done ? '已完成' : '未完成');
    else {
      if (prev.name!==t.name) fields.push('改名：'+prev.name+' → '+t.name);
      if (prev.parentId!==t.parentId) fields.push('移自 '+path(prev,old));
      if (prev.done!==t.done) fields.push(t.done?'已完成':'重新打开');
    }
    const base:FocusTask = prev ?? {id:t.id, name:t.name, createdAt:t.createdAt, done:false, estimatedRounds:0, completedRounds:0};
    const diff = goalDiff(base,t);
    if (diff.timingChanged || base.plannedDay!==t.plannedDay) fields.push('时间：'+timing(t));
    if (diff.noteChanged) fields.push('备注：'+(t.note || '已清空'));
    if (diff.expectationChanged) fields.push('预期：'+([...t.expectedApps??[],...t.expectedDomains??[]].join('、') || '已清空'));
    if (diff.repeatChanged || JSON.stringify([base.repeatRule,base.repeatUntil,base.repeatLimit])!==JSON.stringify([t.repeatRule,t.repeatUntil,t.repeatLimit]))
      fields.push('重复：'+periods[t.repeat??'none']+(t.repeatRule?'（规则已更新）':''));
    if (diff.remindChanged) fields.push('提醒：'+(reminderMinutes(t.remind).map(alarmLabel).join('、')||'关闭'));
    if (diff.orderedChanged) fields.push(t.ordered?'有序':'无序');
    if (diff.backlogChanged) fields.push(t.backlog?'待安排':'已安排');
    if ((prev || t.completedRounds || t.estimatedRounds>1) && (base.estimatedRounds!==t.estimatedRounds || base.completedRounds!==t.completedRounds))
      fields.push('轮次：'+t.completedRounds+'/'+t.estimatedRounds);
    if (base.abandoned?.at!==t.abandoned?.at) fields.push(t.abandoned?'放弃：'+t.abandoned.reason:'恢复');
    if (fields.length) yield path(t,next)+' · '+fields.join('；');
    for (const note of diff.addedCollabNotes) yield path(t,next)+' · 备注（'+note.actor+'）：'+note.text;
  }
  if (before.length===after.length && before.some((t,i)=>after[i].id!==t.id) && before.every(t=>next.has(t.id)))
    yield after[0].name+' · 步骤顺序调整';
}

function* versions(g:Goal, since:number, until:number, peer?:string) {
  const list=g.versions;
  const clipped=(g.revision??list.length)>list.length;
  for(let i=clipped?1:0;i<list.length;i++){
    const v=list[i];
    if(v.at<=since || v.at>until || (peer && v.actorId===peer)) continue;
    let last=i;
    // Only collapse adjacent versions by the same author for the status digest.
    if(peer && v.at!==since+1) while(last+1<list.length){
      const n=list[last+1];
      if(n.actorId!==v.actorId || n.actor!==v.actor || n.at>until || n.at<=since) break;
      last++;
    }
    const end=list[last];
    for(const detail of differences(list[i-1]?.items??[],end.items)){
      const line=stamp(end.at)+' · '+end.actor+' · '+detail;
      yield {at:end.at,text:line.length>4096?line.slice(0,4096)+'…（已截断）':line};
    }
    i=last;
  }
}

export function* goalHistory(g:Goal,inRange:(day:string)=>boolean){
  for(const row of versions(g,-1,Infinity)) if(inRange(localDay(row.at))) yield {change:row.text};
}

export function recentChanges(state:GoalState,peer:string,seen:number,now:number,attachments:AttachmentChange[]=[],offset=0){
  const since=Math.max(now-day,seen);
  const pending=state.goals.map(g=>versions(g,since,now,peer));
  const files=attachments.filter(a=>a.at>since && a.at<=now && a.actorId!==peer).sort((a,b)=>a.at-b.at);
  const sources=[...pending,files.values()];
  const heads=sources.map(source=>source.next().value || undefined);
  let current=-1,count=0;
  const changes:string[]=[];
  let size=0;
  const encoder=new TextEncoder();
  while(true){
    let first=-1;
    for(let i=0;i<heads.length;i++) {
      const candidate=heads[i];
      if(candidate && candidate.at<(heads[first]?.at??Infinity)) first=i;
    }
    if(first<0) return {changes,seenThrough:changes.length||offset?now:seen};
    const row=heads[first]!;
    heads[first]=sources[first].next().value || undefined;
    if(row.at!==current){ current=row.at; count=0; }
    if(row.at===seen+1 && count<offset){ count++; continue; }
    const line=first===pending.length?stamp(row.at)+' · '+row.text:row.text;
    size+=encoder.encode(JSON.stringify(line)).length+1;
    if(size>48*1024) return {changes,moreChanges:true,seenThrough:row.at-1,seenOffset:count};
    changes.push(line);
    count++;
  }
}
