import { ATTACHMENT_INDEX_LIMIT, type AttachmentRequest, type AttachmentResult } from '../goalAttachments';
import type { FocusTask as Task } from '../types';
import { localDay } from './goalDays';

export const COPY_FIELDS = ['计划时间', '已保存备注', '附件名称和路径', '预期应用与网站'] as const;
export type CopyField = typeof COPY_FIELDS[number];

export interface SubtreeItem {
  task: Task;
  depth: number;
}

export type SelectionState = 'unchecked' | 'indeterminate' | 'checked';

const MAX_TREE_DEPTH = 32;

function getTaskChildren(tasks: Task[], parentId: string, childrenByParent?: Map<string, Task[]>): Task[] {
  if (childrenByParent) return childrenByParent.get(parentId) ?? [];
  return tasks.filter((t) => t.parentId === parentId);
}

export function subtreeItems(
  tasks: Task[],
  rootId: string,
  childrenByParent?: Map<string, Task[]>,
): SubtreeItem[] {
  const root = tasks.find((t) => t.id === rootId);
  if (!root) return [];
  const result: SubtreeItem[] = [];
  const seen = new Set<string>();
  const visit = (node: Task, depth: number) => {
    if (depth > MAX_TREE_DEPTH || seen.has(node.id)) return;
    seen.add(node.id);
    result.push({ task: node, depth });
    for (const child of getTaskChildren(tasks, node.id, childrenByParent)) {
      visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return result;
}

export function subtreeIds(
  tasks: Task[],
  rootId: string,
  childrenByParent?: Map<string, Task[]>,
  allowedIds?: ReadonlySet<string>,
): string[] {
  const ids = subtreeItems(tasks, rootId, childrenByParent).map((item) => item.task.id);
  return allowedIds ? ids.filter((id) => allowedIds.has(id)) : ids;
}

export function getSubtreeSelectionState(
  tasks: Task[],
  nodeId: string,
  selectedIds: ReadonlySet<string>,
  childrenByParent?: Map<string, Task[]>,
  allowedIds?: ReadonlySet<string>,
): SelectionState {
  const ids = subtreeIds(tasks, nodeId, childrenByParent, allowedIds);
  if (!ids.length) return 'unchecked';
  let count = 0;
  for (const id of ids) {
    if (selectedIds.has(id)) count++;
  }
  if (count === 0) return 'unchecked';
  if (count === ids.length) return 'checked';
  return 'indeterminate';
}

export function toggleSubtreeSelection(
  tasks: Task[],
  nodeId: string,
  selectedIds: readonly string[],
  childrenByParent?: Map<string, Task[]>,
  allowedIds?: ReadonlySet<string>,
): string[] {
  const ids = subtreeIds(tasks, nodeId, childrenByParent, allowedIds);
  if (!ids.length) return [...selectedIds];
  const currentSet = new Set(selectedIds);
  const allSelected = ids.every((id) => currentSet.has(id));
  if (allSelected) {
    const removeSet = new Set(ids);
    return selectedIds.filter((id) => !removeSet.has(id));
  }
  const next = [...selectedIds];
  for (const id of ids) {
    if (!currentSet.has(id)) {
      currentSet.add(id);
      next.push(id);
    }
  }
  return next;
}

export function toggleSingleSelection(
  selectedIds: readonly string[],
  nodeId: string,
): string[] {
  return selectedIds.includes(nodeId)
    ? selectedIds.filter((id) => id !== nodeId)
    : [...selectedIds, nodeId];
}

export function selectUncompletedIds(tasks: Task[]): string[] {
  return tasks.filter((t) => !t.done).map((t) => t.id);
}

export function rootGoalIdForTask(tasks: Task[], taskId: string): string {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let current = taskId;
  for (let depth = 0; depth <= MAX_TREE_DEPTH; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const parentId = byId.get(current)?.parentId;
    if (!parentId || !byId.has(parentId)) return current;
    current = parentId;
  }
  return current;
}

export function uniqueRootGoalIds(tasks: Task[], selectedIds: Iterable<string>): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    const rootId = rootGoalIdForTask(tasks, id);
    if (!seen.has(rootId)) {
      seen.add(rootId);
      roots.push(rootId);
    }
  }
  return roots;
}

export function formatTaskDetails(
  task: Task,
  fields: readonly CopyField[],
  attachments?: readonly string[],
): string[] {
  const lines: string[] = [];
  if (fields.includes('计划时间')) {
    const stamp = (ms: number) => localDay(ms) + ' ' + new Date(ms).toTimeString().slice(0, 5);
    const time =
      typeof task.plan === 'number'
        ? stamp(task.plan) + (task.planEnd ? ' 至 ' + stamp(task.planEnd) : '')
        : task.plannedDay;
    if (time) lines.push('计划时间：' + time);
  }
  if (fields.includes('已保存备注')) {
    const notes = [task.note, ...(task.collabNotes ?? []).map((entry) => entry.text)];
    for (const note of notes) {
      if (note?.trim()) lines.push(...('备注：' + note).split(/\r?\n/));
    }
  }
  if (fields.includes('预期应用与网站')) {
    if (task.expectedApps?.length) lines.push('预期应用：' + task.expectedApps.join('、'));
    if (task.expectedDomains?.length) lines.push('预期网站：' + task.expectedDomains.join('、'));
  }
  if (attachments?.length) {
    lines.push('所属目标附件：', ...attachments);
  }
  return lines;
}

export function formatSingleGoalPlain(
  task: Task,
  fields: readonly CopyField[],
  attachments?: readonly string[],
): string {
  return [task.name, ...formatTaskDetails(task, fields, attachments)].join('\n');
}

export interface FormatSelectedGoalsOptions {
  tasks: Task[];
  roots: Task[];
  selectedIds: ReadonlySet<string>;
  fields?: readonly CopyField[];
  attachmentsByRoot?: ReadonlyMap<string, readonly string[]>;
  childrenByParent?: Map<string, Task[]>;
}

export function formatSelectedGoalsMarkdown({
  tasks,
  roots,
  selectedIds,
  fields = [],
  attachmentsByRoot,
  childrenByParent,
}: FormatSelectedGoalsOptions): string {
  const blocks: string[] = [];
  const attachedRoots = new Set<string>();

  for (const root of roots) {
    const lines: string[] = [];
    const seen = new Set<string>();
    const rootGoalId = rootGoalIdForTask(tasks, root.id);

    const visit = (node: Task, depth: number, orderedCounter: { n: number } | null) => {
      if (depth > MAX_TREE_DEPTH || seen.has(node.id)) return;
      seen.add(node.id);
      const children = getTaskChildren(tasks, node.id, childrenByParent);
      if (selectedIds.has(node.id)) {
        const indent = '    '.repeat(depth);
        const mark = orderedCounter ? `${orderedCounter.n++}.` : '-';
        lines.push(`${indent}${mark} [${node.done ? 'x' : ' '}] ${node.name}`);
        const nodeAttachments = attachmentsByRoot?.get(node.id)
          ?? (!attachedRoots.has(rootGoalId) ? attachmentsByRoot?.get(rootGoalId) : undefined);
        if (nodeAttachments?.length && (!attachmentsByRoot?.has(node.id) || node.id === rootGoalId)) {
          attachedRoots.add(rootGoalId);
        }
        for (const detail of formatTaskDetails(node, fields, nodeAttachments)) {
          lines.push(`${indent}    ${detail}`);
        }
        const childCounter = node.ordered ? { n: 1 } : null;
        for (const child of children) {
          visit(child, depth + 1, childCounter);
        }
      } else {
        for (const child of children) {
          visit(child, depth, orderedCounter);
        }
      }
    };

    visit(root, 0, null);
    if (lines.length) blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n');
}

export async function fetchGoalAttachmentsByNode(
  targets: Iterable<{ goalId: string; nodeId: string }>,
  fetcher: (request: AttachmentRequest) => Promise<AttachmentResult>,
  isActive: () => boolean = () => true,
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { goalId, nodeId } of targets) {
    const key = `${goalId}:${nodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const names: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await fetcher({ goalId, nodeId, action: 'list', offset, includePaths: true });
      if (!isActive()) return map;
      for (const item of page.items || []) {
        if (!item.removed) {
          if (!item.localPath) throw new Error('missing localPath');
          names.push(item.name === item.localPath ? item.name : item.name + ' — ' + item.localPath);
        }
      }
      if (page.eof !== false) break;
      if (
        page.offset === undefined ||
        !Number.isSafeInteger(page.offset) ||
        page.offset <= offset ||
        page.offset >= ATTACHMENT_INDEX_LIMIT
      ) {
        throw new Error('invalid attachment offset');
      }
      offset = page.offset;
    }
    if (names.length) map.set(nodeId, names);
  }
  return map;
}

export async function fetchGoalAttachmentsByRoot(
  rootIds: Iterable<string>,
  fetcher: (request: AttachmentRequest) => Promise<AttachmentResult>,
  isActive: () => boolean = () => true,
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const uniqueRoots = [...new Set(rootIds)];

  for (const goalId of uniqueRoots) {
    const names: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await fetcher({ goalId, action: 'list', offset, includePaths: true });
      if (!isActive()) return map;
      for (const item of page.items || []) {
        if (!item.removed) {
          if (!item.localPath) throw new Error('missing localPath');
          names.push(item.name === item.localPath ? item.name : item.name + ' — ' + item.localPath);
        }
      }
      if (page.eof !== false) break;
      if (
        page.offset === undefined ||
        !Number.isSafeInteger(page.offset) ||
        page.offset <= offset ||
        page.offset >= ATTACHMENT_INDEX_LIMIT
      ) {
        throw new Error('invalid attachment offset');
      }
      offset = page.offset;
    }
    if (names.length) map.set(goalId, names);
  }

  return map;
}
