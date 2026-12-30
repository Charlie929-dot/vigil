import { GOAL_COLLAB_NOTES_MAX_PER_TASK } from '../../server/limits.js';
import type { AttachmentAPI } from '../goalAttachments';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import { activeTasks, updateGoals, type GoalState } from '../engine/goals';
import type { Patch } from '../engine/goalTree';
import { notifyChanged } from './GoalAttachments';
import type { Injection } from './devInjections';

type Field = '备注' | '拆解' | '排期' | '标题';
type Restore = (state: GoalState) => void;
function find(state: GoalState, id: string) {
  const task = activeTasks(state).find(t => t.id === id);
  if (!task) throw Error('该目标已移除');
  return task;
}

export function editPreviewField(state: GoalState, id: string, field: Field, now: number): Restore {
  const task = find(state, id);
  if (field === '备注') {
    if ((task.collabNotes?.length ?? 0) >= GOAL_COLLAB_NOTES_MAX_PER_TASK) throw Error('备注已满');
    const text = '已整理「' + task.name.slice(0, 50) + '」的要点，下一步核对细节并补齐遗漏。';
    updateGoals(state, { type: 'tree', op: 'collabNote', id, text }, now);
    const entry = find(state, id).collabNotes!.at(-1)!;
    return next => {
      const current = find(next, id).collabNotes?.find(note => note.id === entry.id);
      if (!current) return;
      if (current.text !== text) throw Error('这条备注已编辑，已保留修改');
      updateGoals(next, { type: 'tree', op: 'deleteCollabNote', id, noteId: entry.id }, Date.now());
    };
  }
  if (field === '拆解') {
    const existing = new Set(activeTasks(state).map(t => t.id));
    updateGoals(state, { type: 'split', parentId: id, names: ['整理所需资料', '核对结果并记录问题'], ordered: !!task.ordered }, now);
    const added = activeTasks(state).filter(t => t.parentId === id && !existing.has(t.id));
    return next => {
      const rows = activeTasks(next);
      for (const child of added) {
        const current = rows.find(t => t.id === child.id);
        if (!current) continue;
        const normalized = (row: typeof child) => JSON.stringify({ backlog: false, linked: false, ...row },
          Object.keys({ ...current, ...child, backlog: false, linked: false }).sort());
        if (normalized(current) !== normalized(child) || rows.some(t => t.parentId === child.id))
          throw Error('子任务已有变化，已保留修改');
      }
      for (const child of added) {
        if (rows.some(t => t.id === child.id)) updateGoals(next, { type: 'remove', id: child.id }, Date.now());
      }
    };
  }
  let before: Patch;
  let patch: Patch;
  if (field === '标题') {
    before = { name: task.name };
    patch = { name: '复核 · ' + task.name.slice(0, 490) };
  } else {
    if (task.backlog || task.missingTime || (task.repeat && task.repeat !== 'none')) throw Error('当前目标不适用此排期');
    const day = task.plannedDay ? new Date(task.plannedDay + 'T12:00') :
      new Date(typeof task.plan === 'number' ? task.plan : now);
    const plan = day.setHours(day.getHours() === 14 ? 15 : 14, 0, 0, 0);
    before = { plan: task.plan, planEnd: task.planEnd, plannedDay: task.plannedDay };
    patch = { plan, planEnd: plan + 30 * 60000 };
  }
  updateGoals(state, { type: 'tree', op: 'edit', ids: [id], patch }, now);
  return next => {
    const current = find(next, id);
    if (Object.entries(patch).some(([key, value]) => current[key as keyof Patch] !== value))
      throw Error('该字段已编辑，已保留修改');
    updateGoals(next, { type: 'tree', op: 'edit', ids: [id], patch: before }, Date.now());
  };
}

type TextControl = HTMLTextAreaElement | HTMLInputElement;
function isTextControl(el: Element): el is TextControl {
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['search', 'text'].includes(el.type));
}
const drafts = new WeakMap<TextControl, { before: string; after: string }>();

function draftControl(el: TextControl): Injection {
  const note = el.getAttribute('aria-label')?.includes('备注');
  const search = el instanceof HTMLInputElement;
  const sample = search ? '学习' : note ? '已核对原始记录，待补充访谈摘要。' :
    el.closest('.gt-split-form') ? '整理访谈提纲' : '复核调研数据';
  const previous = drafts.get(el);
  const restore = previous && previous.after === el.value ? previous : undefined;
  return {
    target: '草稿', label: restore ? '恢复原草稿' : search ? '填写搜索词' : note ? '填写备注草稿' : '填写任务草稿',
    run: () => {
      const before = el.value;
      const after = restore ? restore.before : before + (before ? ' ' : '') + sample;
      if (el.maxLength >= 0 && after.length > el.maxLength) throw Error('草稿已达字数上限');
      // Dispatch the same input event as typing, without submitting the form.
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, after);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (restore) drafts.delete(el);
      else drafts.set(el, { before, after });
    },
  };
}

export function goalControl(region: Injection['target'], el: Element, api: AttachmentAPI): Injection[] {
  if (region === '草稿' && isTextControl(el)) return [draftControl(el)];
  const id = el.closest<HTMLElement>('.gt-tree')?.dataset.node;
  if (!id) return [];
  if (region === '本轮' || region === '完成') {
    const pressed = el.getAttribute('aria-pressed') === 'true';
    return [{ target: region, label: region === '本轮' ? (pressed ? '移出本轮' : '加入本轮') : (pressed ? '撤销完成' : '标记完成'),
      run: () => (el as HTMLButtonElement).click() }];
  }
  if (region === '附件') {
    const goalId = el.getAttribute('data-dev-owner');
    if (!goalId) return [];
    return (['pickFile', 'pickFolder', 'screenshot'] as const).map((action, index) => ({
      target: region, key: 'attachment:' + goalId + ':' + action,
      label: ['会议记录文件', '项目文件夹', '截图'][index],
      run: async () => {
        const { item } = await api.goalAttachments({ goalId, action });
        if (!item) throw Error('附件未写入');
        notifyChanged(goalId);
        return async () => {
          await api.goalAttachments({ goalId, action: 'remove', attachmentId: item.id });
          notifyChanged(goalId);
        };
      },
    }));
  }
  if (region !== '备注' && region !== '排期' && region !== '标题' && region !== '拆解') return [];
  return [{ target: region, key: region + ':' + id,
    label: { 备注: '追加一条备注', 排期: '安排 30 分钟', 标题: '更新此标题', 拆解: '追加两个子任务' }[region],
    run: async () => {
      const bridge = devDesktopBridge;
      if (!bridge) throw Error('预览未连接');
      let restore: Restore;
      await bridge.editGoal(state => { restore = editPreviewField(state, id, region, Date.now()); });
      return () => bridge.editGoal(restore);
    },
  }];
}

const takenDrafts = new WeakMap<TextControl, string>();

export function takeControl(el: Element, regions: Injection['target'][]): Injection[] {
  if (isTextControl(el) && regions.includes('草稿')) {
    const saved = takenDrafts.get(el);
    if (!saved && !el.value) return [];
    return [{ target: '草稿', label: (saved ? '放回' : '吸走') + (el instanceof HTMLInputElement ? '搜索词' : '草稿'), run: () => {
      if (saved && el.value) throw Error('已有新草稿，请先处理');
      if (saved) takenDrafts.delete(el);
      else takenDrafts.set(el, el.value);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, saved ?? '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } }];
  }
  const id = el.closest<HTMLElement>('.gt-tree')?.dataset.node;
  if (!id || !regions.includes('备注')) return [];
  return [{ target: '备注', key: 'take:' + id, label: '吸走最新备注', run: async () => {
    const bridge = devDesktopBridge;
    if (!bridge) throw Error('预览未连接');
    let restore: Restore;
    await bridge.editGoal(state => {
      const task = find(state, id);
      const entry = task.collabNotes?.at(-1);
      const note = task.note;
      if (!entry && !note) throw Error('没有可吸取的备注');
      if (entry) updateGoals(state, { type: 'tree', op: 'deleteCollabNote', id, noteId: entry.id }, Date.now());
      else updateGoals(state, { type: 'tree', op: 'edit', ids: [id], patch: { note: '' } }, Date.now());
      restore = next => {
        const row = find(next, id);
        if (entry) {
          const list = row.collabNotes ?? [];
          if (list.some(n => n.id === entry.id)) return;
          if (list.length >= GOAL_COLLAB_NOTES_MAX_PER_TASK) throw Error('备注已满');
          updateGoals(next, { type: 'tree', op: 'collabNote', id, text: entry.text }, Date.now());
          const updated = find(next, id);
          updated.collabNotes = [...list, entry];
        } else {
          if (row.note) throw Error('已有新备注，已保留修改');
          updateGoals(next, { type: 'tree', op: 'edit', ids: [id], patch: { note } }, Date.now());
        }
      };
    });
    return () => bridge.editGoal(restore);
  } }];
}
