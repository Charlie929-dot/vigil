import { describe, expect, it } from 'vitest';
import { buildDevGoals } from './devGoalSeed';
import { goalDays, localDay } from './goalDays';
import { activeTasks, updateGoals } from './goals';
import {
  extractMatchSnippet,
  parseSearchWords,
  searchGoals,
  splitHighlightSegments,
} from './goalSearch';

const NOW = new Date('2026-12-31T10:00:00').getTime();

function createSampleFixture() {
  const state = buildDevGoals(
    [
      {
        id: 'g-listen',
        name: '完成英语听力练习',
        note: '先听第 3 段，标出漏听的关键词，再核对原文。',
        expectedApps: ['code'],
        expectedDomains: ['mooc.example'],
        plan: NOW + 3600_000,
        planEnd: NOW + 5400_000,
        repeat: 'daily',
      },
      {
        id: 'g-interview',
        name: '整理访谈笔记',
        ordered: true,
        note: '按访谈主题归类，保留受访者原话。',
        children: [
          { id: 'c-findings', name: '提炼三个发现' },
          { id: 'c-raw', name: '核对原始记录', done: true },
          {
            id: 'c-feedback',
            name: '整理反馈',
            children: [
              { id: 'c-group', name: '归类意见' },
              { id: 'c-priority', name: '标注优先级' },
            ],
          },
        ],
      },
      {
        id: 'g-review',
        name: '准备明日评审',
        plannedDay: localDay(NOW, 1),
        note: '整理待确认的问题和备选方案。',
      },
      {
        id: 'g-reading',
        name: '梳理下周阅读清单',
        backlog: true,
        children: [
          { id: 'c-filter', name: '筛选资料' },
          { id: 'c-estimate', name: '预估阅读时间' },
        ],
      },
      {
        id: 'g-archive',
        name: '归档上周会议纪要',
        done: true,
        note: '已核对负责人和截止时间。',
      },
    ],
    NOW,
  );
  updateGoals(
    state,
    { type: 'tree', op: 'collabNote', id: 'c-findings', text: '助手补充：重点关注留存率曲线', actor: '学习助手' },
    NOW + 1000,
  );
  const calendar = goalDays(activeTasks(state), NOW);
  return { state, calendar };
}

describe('goalSearch 目标搜索引擎', () => {
  it('空查询返回空结果', () => {
    const { state, calendar } = createSampleFixture();
    const res = searchGoals(state, calendar.later, '   ');
    expect(res.words).toEqual([]);
    expect(res.allMatches).toEqual([]);
    expect(res.directIds.size).toBe(0);
    expect(res.visibleIds.size).toBe(0);
    expect(res.expandIds.size).toBe(0);
  });

  it('支持按标题、备注、协作备注和预期应用/网站匹配，并生成摘要', () => {
    const { state, calendar } = createSampleFixture();

    const byNote = searchGoals(state, calendar.later, '关键词');
    expect(byNote.allMatches.map((m) => m.task.id)).toEqual(['g-listen']);
    expect(byNote.allMatches[0].matchedFields).toContain('note');
    expect(byNote.allMatches[0].snippetLabel).toBe('备注');
    expect(byNote.allMatches[0].snippet).toContain('关键词');

    const byCollab = searchGoals(state, calendar.later, '留存率');
    expect(byCollab.allMatches.map((m) => m.task.id)).toEqual(['c-findings']);
    expect(byCollab.allMatches[0].matchedFields).toContain('collabNote');
    expect(byCollab.allMatches[0].snippetLabel).toContain('学习助手');
    expect(byCollab.expandIds.has('g-interview')).toBe(true);

    const byExpect = searchGoals(state, calendar.later, 'MOOC.EXAMPLE');
    expect(byExpect.allMatches.map((m) => m.task.id)).toEqual(['g-listen']);
    expect(byExpect.allMatches[0].matchedFields).toContain('expectation');
    expect(byExpect.allMatches[0].snippetLabel).toBe('预期');
  });

  it('命中深层子步骤时自动标记所有祖先为可见且需展开，不误拉无关兄弟节点', () => {
    const { state, calendar } = createSampleFixture();
    const res = searchGoals(state, calendar.later, '优先级');

    expect([...res.directIds]).toEqual(['c-priority']);
    expect(res.visibleIds.has('c-priority')).toBe(true);
    expect(res.visibleIds.has('c-feedback')).toBe(true);
    expect(res.visibleIds.has('g-interview')).toBe(true);
    // Unrelated siblings should be filtered out
    expect(res.visibleIds.has('c-findings')).toBe(false);
    expect(res.visibleIds.has('c-group')).toBe(false);
    // Ancestors must be auto-expanded
    expect(res.expandIds.has('g-interview')).toBe(true);
    expect(res.expandIds.has('c-feedback')).toBe(true);
    // Breadcrumb reflects hierarchy
    expect(res.matchById.get('c-priority')?.ancestors).toEqual(['整理访谈笔记', '整理反馈']);
  });

  it('支持跨父子路径多词组合搜索，且命中父任务时保留其子树可见性', () => {
    const { state, calendar } = createSampleFixture();

    const cross = searchGoals(state, calendar.later, '访谈 优先级');
    expect([...cross.directIds]).toEqual(['c-priority']);
    expect(cross.matchById.get('c-priority')?.matchedFields).toContain('ancestor');

    const parentHit = searchGoals(state, calendar.later, '整理访谈');
    expect([...parentHit.directIds]).toEqual(['g-interview']);
    // Descendants remain visible when parent matches directly
    expect(parentHit.visibleIds.has('c-findings')).toBe(true);
    expect(parentHit.visibleIds.has('c-priority')).toBe(true);
  });

  it('正确归类并统计跨视图（今日/以后/待安排/已归档）匹配数', () => {
    const { state, calendar } = createSampleFixture();

    expect(searchGoals(state, calendar.later, '评审').countsByView).toEqual({
      today: 0,
      later: 1,
      waiting: 0,
      archive: 0,
    });
    expect(searchGoals(state, calendar.later, '筛选资料').countsByView).toEqual({
      today: 0,
      later: 0,
      waiting: 1,
      archive: 0,
    });
    expect(searchGoals(state, calendar.later, '会议纪要').countsByView).toEqual({
      today: 0,
      later: 0,
      waiting: 0,
      archive: 1,
    });
    // Query matching across multiple views ("核对" hits c-raw in today + g-listen note in today + g-archive note in archive)
    const multi = searchGoals(state, calendar.later, '核对');
    expect(multi.countsByView.today).toBe(2);
    expect(multi.countsByView.archive).toBe(1);
    expect(multi.allMatches[0].view).toBe('today');
  });

  it('高亮分词与长文本摘要正确处理多词、大小写与边界', () => {
    expect(parseSearchWords('  英语  听力  英语 ')).toEqual(['英语', '听力']);
    const segs = splitHighlightSegments('Review English & english notes', ['english', 'notes']);
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(['English', 'english', 'notes']);

    const longNote = '这是一段很长的目标备注，前面有很多铺垫内容，用于测试长文本在命中中间某个特殊关键词之后能否正确截断并带上省略号。';
    const snippet = extractMatchSnippet(longNote, ['特殊关键词'], 24);
    expect(snippet).toContain('特殊关键词');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });
});
