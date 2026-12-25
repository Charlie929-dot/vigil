import { describe, expect, it } from 'vitest';
import { FINDER_GROUP_LABELS, groupFinderItems, type FinderGroupId } from './finderModel';

describe('groupFinderItems', () => {
  it('按固定语义顺序分组并省略空分组，同时保持连续 flatIndex', () => {
    const input: Array<{ name: string; group: FinderGroupId }> = [
      { name: '申请时间 · Steam', group: 'request' },
      { name: '今日专注', group: 'nav' },
      { name: 'Discord · 待补充', group: 'record' },
      { name: '夜间模式', group: 'action' },
      { name: '守护规则', group: 'nav' },
      { name: '演示 · 番茄计时', group: 'demo' },
      { name: '管理助手 · Muse', group: 'companion' },
    ];

    const { sections, flat } = groupFinderItems(input);
    expect(sections.map((s) => s.id)).toEqual(['nav', 'action', 'demo', 'record', 'request', 'companion']);
    expect(sections.map((s) => s.label)).toEqual([
      FINDER_GROUP_LABELS.nav,
      FINDER_GROUP_LABELS.action,
      FINDER_GROUP_LABELS.demo,
      FINDER_GROUP_LABELS.record,
      FINDER_GROUP_LABELS.request,
      FINDER_GROUP_LABELS.companion,
    ]);

    expect(flat.map((item) => item.name)).toEqual([
      '今日专注',
      '守护规则',
      '夜间模式',
      '演示 · 番茄计时',
      'Discord · 待补充',
      '申请时间 · Steam',
      '管理助手 · Muse',
    ]);

    let expected = 0;
    for (const section of sections) {
      for (const item of section.items) {
        expect(item.flatIndex).toBe(expected);
        expect(flat[item.flatIndex].name).toBe(item.name);
        expected++;
      }
    }
    expect(expected).toBe(flat.length);
  });

  it('空列表返回空分组与空扁平数组', () => {
    expect(groupFinderItems([])).toEqual({ sections: [], flat: [] });
  });
});
