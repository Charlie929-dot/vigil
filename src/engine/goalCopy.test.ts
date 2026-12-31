import { describe, it, expect, vi } from 'vitest';
import type { FocusTask as Task } from '../types';
import {
  COPY_FIELDS,
  subtreeItems,
  subtreeIds,
  getSubtreeSelectionState,
  toggleSubtreeSelection,
  toggleSingleSelection,
  selectUncompletedIds,
  rootGoalIdForTask,
  uniqueRootGoalIds,
  formatTaskDetails,
  formatSingleGoalPlain,
  formatSelectedGoalsMarkdown,
  fetchGoalAttachmentsByRoot,
} from './goalCopy';

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    name: overrides.name ?? id,
    done: false,
    createdAt: 1,
    ...overrides,
  };
}

describe('goalCopy', () => {
  it('exposes the 4 optional copy fields in canonical order', () => {
    expect(COPY_FIELDS).toEqual(['计划时间', '已保存备注', '附件名称和路径', '预期应用与网站']);
  });

  it('traverses subtree in pre-order with depth and respects custom children ordering', () => {
    const tasks = [
      makeTask('r1', { name: '根目标' }),
      makeTask('c1', { name: '子1', parentId: 'r1' }),
      makeTask('c2', { name: '子2', parentId: 'r1' }),
      makeTask('g1', { name: '孙1', parentId: 'c1' }),
      makeTask('other', { name: '其他' }),
    ];
    expect(subtreeItems(tasks, 'r1').map((x) => [x.task.id, x.depth])).toEqual([
      ['r1', 0],
      ['c1', 1],
      ['g1', 2],
      ['c2', 1],
    ]);

    const customChildren = new Map<string, Task[]>([
      ['r1', [tasks[2], tasks[1]]],
      ['c1', [tasks[3]]],
    ]);
    expect(subtreeItems(tasks, 'r1', customChildren).map((x) => [x.task.id, x.depth])).toEqual([
      ['r1', 0],
      ['c2', 1],
      ['c1', 1],
      ['g1', 2],
    ]);
  });

  it('selectUncompletedIds filters only undone tasks', () => {
    const tasks = [
      makeTask('a', { done: false }),
      makeTask('b', { done: true }),
      makeTask('c', { done: false }),
    ];
    expect(selectUncompletedIds(tasks)).toEqual(['a', 'c']);
    expect(selectUncompletedIds([makeTask('x', { done: true })])).toEqual([]);
  });

  it('resolves root goal IDs and deduplicates them in encounter order', () => {
    const tasks = [
      makeTask('r1'),
      makeTask('c1', { parentId: 'r1' }),
      makeTask('g1', { parentId: 'c1' }),
      makeTask('r2'),
      makeTask('c2', { parentId: 'r2' }),
    ];
    expect(rootGoalIdForTask(tasks, 'g1')).toBe('r1');
    expect(rootGoalIdForTask(tasks, 'r2')).toBe('r2');
    expect(uniqueRootGoalIds(tasks, ['g1', 'c1', 'c2', 'r1', 'r2'])).toEqual(['r1', 'r2']);
  });

  it('formats full subtree markdown preserving ordered and unordered lists', () => {
    const tasks = [
      makeTask('r1', { name: '发布版本', ordered: true }),
      makeTask('c1', { name: '准备文档', parentId: 'r1', done: true }),
      makeTask('c2', { name: '跑测试', parentId: 'r1', done: false }),
      makeTask('g1', { name: '单元测试', parentId: 'c2', done: true }),
      makeTask('g2', { name: '集成测试', parentId: 'c2', done: false }),
    ];
    const md = formatSelectedGoalsMarkdown({
      tasks,
      roots: [tasks[0]],
      selectedIds: new Set(['r1', 'c1', 'c2', 'g1', 'g2']),
    });
    expect(md).toBe([
      '- [ ] 发布版本',
      '    1. [x] 准备文档',
      '    2. [ ] 跑测试',
      '        - [x] 单元测试',
      '        - [ ] 集成测试',
    ].join('\n'));
  });

  it('outputs selected children cleanly when their parent is not selected', () => {
    const tasks = [
      makeTask('r1', { name: '父目标' }),
      makeTask('c1', { name: '子项A', parentId: 'r1' }),
      makeTask('g1', { name: '孙项A1', parentId: 'c1', done: true }),
      makeTask('c2', { name: '子项B', parentId: 'r1' }),
    ];
    // Only c1 and g1 selected, r1 not selected -> c1 at depth 0, g1 at depth 1
    expect(
      formatSelectedGoalsMarkdown({
        tasks,
        roots: [tasks[0]],
        selectedIds: new Set(['c1', 'g1']),
      }),
    ).toBe([
      '- [ ] 子项A',
      '    - [x] 孙项A1',
    ].join('\n'));

    // Grandparent r1 + grandchild g1 selected, middle parent c1 skipped -> g1 indented 1 level under r1
    expect(
      formatSelectedGoalsMarkdown({
        tasks,
        roots: [tasks[0]],
        selectedIds: new Set(['r1', 'g1']),
      }),
    ).toBe([
      '- [ ] 父目标',
      '    - [x] 孙项A1',
    ].join('\n'));
  });

  it('formats uncompleted-only selection and renumbers ordered children cleanly', () => {
    const tasks = [
      makeTask('r1', { name: '周报', ordered: true }),
      makeTask('c1', { name: '收集数据', parentId: 'r1', done: true }),
      makeTask('c2', { name: '撰写总结', parentId: 'r1', done: false }),
      makeTask('c3', { name: '发送邮件', parentId: 'r1', done: false }),
    ];
    const uncompleted = new Set(selectUncompletedIds(tasks));
    expect(
      formatSelectedGoalsMarkdown({
        tasks,
        roots: [tasks[0]],
        selectedIds: uncompleted,
      }),
    ).toBe([
      '- [ ] 周报',
      '    1. [ ] 撰写总结',
      '    2. [ ] 发送邮件',
    ].join('\n'));
  });

  it('separates multiple root goals with a blank line and skips unselected roots', () => {
    const tasks = [
      makeTask('r1', { name: '目标一' }),
      makeTask('c1', { name: '步骤一', parentId: 'r1' }),
      makeTask('r2', { name: '目标二（未选）' }),
      makeTask('r3', { name: '目标三' }),
      makeTask('c3', { name: '步骤三', parentId: 'r3', done: true }),
    ];
    const md = formatSelectedGoalsMarkdown({
      tasks,
      roots: [tasks[0], tasks[2], tasks[3]],
      selectedIds: new Set(['r1', 'c1', 'c3']),
    });
    expect(md).toBe([
      '- [ ] 目标一',
      '    - [ ] 步骤一',
      '',
      '- [x] 步骤三',
    ].join('\n'));
  });

  it('includes optional details and attaches root attachments once on the first selected node of each root', () => {
    const planStart = +new Date(2026, 11, 31, 9, 30);
    const planEnd = +new Date(2026, 11, 31, 10, 45);
    const tasks = [
      makeTask('r1', {
        name: '架构设计',
        plan: planStart,
        planEnd,
        note: '第一行\n第二行',
        collabNotes: [{ id: 'n1', at: 100, actor: '助手', text: '补充说明' }],
        expectedApps: ['code'],
        expectedDomains: ['docs.example'],
      }),
      makeTask('c1', { name: '画图', parentId: 'r1', plannedDay: '2026-12-31' }),
      makeTask('r2', { name: '评审' }),
      makeTask('c2', { name: '准备材料', parentId: 'r2' }),
    ];
    const attachmentsByRoot = new Map<string, string[]>([
      ['r1', ['spec.md — C:\\docs\\spec.md']],
      ['r2', ['deck.pdf — C:\\docs\\deck.pdf']],
    ]);

    const md = formatSelectedGoalsMarkdown({
      tasks,
      roots: [tasks[0], tasks[2]],
      selectedIds: new Set(['r1', 'c1', 'c2']),
      fields: [...COPY_FIELDS],
      attachmentsByRoot,
    });

    expect(md).toBe([
      '- [ ] 架构设计',
      '    计划时间：2026-12-31 09:30 至 2026-12-31 10:45',
      '    备注：第一行',
      '    第二行',
      '    备注：补充说明',
      '    预期应用：code',
      '    预期网站：docs.example',
      '    所属目标附件：',
      '    spec.md — C:\\docs\\spec.md',
      '    - [ ] 画图',
      '        计划时间：2026-12-31',
      '',
      '- [ ] 准备材料',
      '    所属目标附件：',
      '    deck.pdf — C:\\docs\\deck.pdf',
    ].join('\n'));
  });

  it('formats single goal plain text with details when no children exist', () => {
    const task = makeTask('solo', { name: '单独任务', note: '记得核对' });
    expect(
      formatSingleGoalPlain(task, ['已保存备注'], ['a.txt — C:\\a.txt']),
    ).toBe(['单独任务', '备注：记得核对', '所属目标附件：', 'a.txt — C:\\a.txt'].join('\n'));
    expect(formatTaskDetails(task, [])).toEqual([]);
  });

  it('deduplicates attachment fetches per root goal ID and paginates safely', async () => {
    const fetcher = vi.fn(async (req: { goalId: string; offset?: number }) => {
      if (req.goalId === 'r1' && req.offset === 0) {
        return {
          items: [
            { id: '1', name: 'a.txt', kind: 'file' as const, revision: '1', localPath: 'C:\\a.txt' },
            { id: '2', name: 'removed.txt', kind: 'file' as const, revision: '1', localPath: 'C:\\r.txt', removed: true },
          ],
          eof: false,
          offset: 2,
        };
      }
      if (req.goalId === 'r1' && req.offset === 2) {
        return {
          items: [
            { id: '3', name: 'C:\\same.txt', kind: 'file' as const, revision: '1', localPath: 'C:\\same.txt' },
          ],
          eof: true,
        };
      }
      return {
        items: [{ id: '4', name: 'b.pdf', kind: 'file' as const, revision: '1', localPath: 'C:\\b.pdf' }],
        eof: true,
      };
    });

    const result = await fetchGoalAttachmentsByRoot(['r1', 'r1', 'r2', 'r1'], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(3); // 2 pages for r1 + 1 page for r2
    expect(result.get('r1')).toEqual(['a.txt — C:\\a.txt', 'C:\\same.txt']);
    expect(result.get('r2')).toEqual(['b.pdf — C:\\b.pdf']);
  });

  it('rejects missing localPath or stalled pagination offset and stops when inactive', async () => {
    await expect(
      fetchGoalAttachmentsByRoot(['r1'], async () => ({
        items: [{ id: '1', name: 'bad', kind: 'file', revision: '1' }],
        eof: true,
      })),
    ).rejects.toThrow('missing localPath');

    await expect(
      fetchGoalAttachmentsByRoot(['r1'], async () => ({
        items: [{ id: '1', name: 'ok', kind: 'file', revision: '1', localPath: 'C:\\ok' }],
        eof: false,
        offset: 0,
      })),
    ).rejects.toThrow('invalid attachment offset');

    let active = true;
    const partial = await fetchGoalAttachmentsByRoot(
      ['r1', 'r2'],
      async () => {
        active = false;
        return {
          items: [{ id: '1', name: 'ok', kind: 'file', revision: '1', localPath: 'C:\\ok' }],
          eof: true,
        };
      },
      () => active,
    );
    expect(partial.size).toBe(0);
  });

  it('computes subtree selection state (unchecked, indeterminate, checked) accurately', () => {
    const tasks = [
      makeTask('r1', { name: '父目标', folded: true }),
      makeTask('c1', { name: '子1', parentId: 'r1' }),
      makeTask('c2', { name: '子2', parentId: 'r1' }),
      makeTask('g1', { name: '孙1', parentId: 'c1' }),
    ];

    expect(subtreeIds(tasks, 'r1')).toEqual(['r1', 'c1', 'g1', 'c2']);
    expect(getSubtreeSelectionState(tasks, 'r1', new Set())).toBe('unchecked');
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(['r1', 'c1', 'g1', 'c2']))).toBe('checked');
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(['c1', 'g1']))).toBe('indeterminate');
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(['r1']))).toBe('indeterminate');
    expect(getSubtreeSelectionState(tasks, 'c1', new Set(['c1', 'g1']))).toBe('checked');
    expect(getSubtreeSelectionState(tasks, 'c1', new Set(['g1']))).toBe('indeterminate');
    expect(getSubtreeSelectionState(tasks, 'g1', new Set(['g1']))).toBe('checked');
    expect(getSubtreeSelectionState(tasks, 'g1', new Set())).toBe('unchecked');
    expect(getSubtreeSelectionState(tasks, 'missing', new Set(['r1']))).toBe('unchecked');

    // Respects allowedIds filter (e.g. search results)
    const allowed = new Set(['r1', 'c2']);
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(['r1', 'c2']), undefined, allowed)).toBe('checked');
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(['r1']), undefined, allowed)).toBe('indeterminate');
  });

  it('cascades parent toggle to all descendants (including folded) and unchecks when all checked', () => {
    const tasks = [
      makeTask('r1', { name: '父目标', folded: true }),
      makeTask('c1', { name: '子1', parentId: 'r1' }),
      makeTask('g1', { name: '孙1', parentId: 'c1' }),
      makeTask('c2', { name: '子2', parentId: 'r1' }),
      makeTask('r2', { name: '其他目标' }),
    ];

    // Toggle unchecked parent -> selects entire subtree while preserving unrelated r2
    const afterSelectAll = toggleSubtreeSelection(tasks, 'r1', ['r2']);
    expect(afterSelectAll).toEqual(['r2', 'r1', 'c1', 'g1', 'c2']);

    // Toggle a leaf child -> unchecks only that leaf, parent becomes indeterminate
    const afterUncheckLeaf = toggleSubtreeSelection(tasks, 'g1', afterSelectAll);
    expect(afterUncheckLeaf).toEqual(['r2', 'r1', 'c1', 'c2']);
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(afterUncheckLeaf))).toBe('indeterminate');
    expect(getSubtreeSelectionState(tasks, 'c1', new Set(afterUncheckLeaf))).toBe('indeterminate');

    // Toggle indeterminate parent -> selects all missing descendants
    const afterReCheckParent = toggleSubtreeSelection(tasks, 'r1', afterUncheckLeaf);
    expect(afterReCheckParent).toEqual(['r2', 'r1', 'c1', 'c2', 'g1']);
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(afterReCheckParent))).toBe('checked');

    // Toggle fully checked parent -> unchecks entire subtree while keeping r2
    const afterUncheckAll = toggleSubtreeSelection(tasks, 'r1', afterReCheckParent);
    expect(afterUncheckAll).toEqual(['r2']);
    expect(getSubtreeSelectionState(tasks, 'r1', new Set(afterUncheckAll))).toBe('unchecked');

    // With allowedIds, only allowed nodes are toggled
    const allowed = new Set(['r1', 'c2']);
    const afterFiltered = toggleSubtreeSelection(tasks, 'r1', [], undefined, allowed);
    expect(afterFiltered).toEqual(['r1', 'c2']);
    expect(toggleSubtreeSelection(tasks, 'r1', afterFiltered, undefined, allowed)).toEqual([]);
  });

  it('toggles single node independently for board multi-select without affecting parent or children', () => {
    const tasks = [
      makeTask('r1', { name: '父目标' }),
      makeTask('c1', { name: '子1', parentId: 'r1' }),
      makeTask('c2', { name: '子2', parentId: 'r1' }),
    ];

    // Selecting a child does NOT select its parent
    const pickedChild = toggleSingleSelection([], 'c1');
    expect(pickedChild).toEqual(['c1']);
    expect(pickedChild.includes('r1')).toBe(false);

    // Selecting a parent does NOT cascade to its children
    const pickedParentAndChild = toggleSingleSelection(pickedChild, 'r1');
    expect(pickedParentAndChild).toEqual(['c1', 'r1']);
    expect(pickedParentAndChild.includes('c2')).toBe(false);

    // Unselecting parent leaves child intact
    const onlyChildAgain = toggleSingleSelection(pickedParentAndChild, 'r1');
    expect(onlyChildAgain).toEqual(['c1']);

    // Markdown formatting cleanly lifts the independently selected child
    expect(
      formatSelectedGoalsMarkdown({
        tasks,
        roots: [tasks[0]],
        selectedIds: new Set(onlyChildAgain),
      }),
    ).toBe('- [ ] 子1');
  });
});
