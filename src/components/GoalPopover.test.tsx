import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computePopoverPlacement } from './GoalPopover';

describe('GoalPopover 定位稳定性', () => {
  it('在锚点下方打开后展开与收起内容时保持 top 不变且不向上翻转', () => {
    // 锚点位于视口中上部偏下，初始菜单可放下，但展开「自选」/「附加信息」后会超出下方空间
    const anchorRect = { top: 420, bottom: 452, left: 600, right: 632 };
    const viewportWidth = 1280;
    const viewportBottom = 760;

    // 初始打开：below = 760 - 452 - 14 = 294，scrollHeight = 180 -> 放在下方
    const initial = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 180,
      offsetHeight: 180,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: undefined,
    });
    expect(initial.up).toBe(false);
    expect(initial.top).toBe(458); // r.bottom + 6
    expect(initial.maxHeight).toBe(294); // bottom - top - 8

    // 展开内容（scrollHeight 暴涨到 520，远超 below 且 above=406 > below=294）
    const expanded = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 520,
      offsetHeight: initial.maxHeight,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: initial.up,
    });
    expect(expanded.up).toBe(false);
    expect(expanded.top).toBe(initial.top);
    expect(expanded.maxHeight).toBe(initial.maxHeight);

    // 收起内容回到 180：top 依然保持稳定不跳动
    const collapsed = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 180,
      offsetHeight: 180,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: expanded.up,
    });
    expect(collapsed.up).toBe(false);
    expect(collapsed.top).toBe(initial.top);
    expect(collapsed.maxHeight).toBe(initial.maxHeight);
  });

  it('在视口底部附近打开时固定在上方，内容增减不会翻回下方且底边贴紧锚点上方', () => {
    const anchorRect = { top: 680, bottom: 712, left: 600, right: 632 };
    const viewportWidth = 1280;
    const viewportBottom = 760;

    // 初始打开：below = 34 < 182 且 above = 666 > below -> 放在上方
    const initial = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 180,
      offsetHeight: 180,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: undefined,
    });
    expect(initial.up).toBe(true);
    expect(initial.maxHeight).toBe(666); // r.top - 14
    expect(initial.top).toBe(494); // 680 - 6 - 180
    expect(initial.top + 180).toBe(anchorRect.top - 6);

    // 内容展开到 420：继续在上方，向上生长，底边仍贴在 r.top - 6
    const expanded = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 420,
      offsetHeight: 420,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: initial.up,
    });
    expect(expanded.up).toBe(true);
    expect(expanded.maxHeight).toBe(666);
    expect(expanded.top).toBe(254); // 680 - 6 - 420
    expect(expanded.top + 420).toBe(anchorRect.top - 6);

    // 内容超出 maxHeight（900）：被夹在顶部留白 8px，不溢出视口
    const overflowed = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 900,
      offsetHeight: 900,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: expanded.up,
    });
    expect(overflowed.up).toBe(true);
    expect(overflowed.top).toBe(8);

    // 内容大幅收缩到 24px（即使 below=34 放得下）：仍锁定在上方不翻转
    const shrunk = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 24,
      offsetHeight: 24,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: overflowed.up,
    });
    expect(shrunk.up).toBe(true);
    expect(shrunk.top).toBe(650); // 680 - 6 - 24
    expect(shrunk.top + 24).toBe(anchorRect.top - 6);
  });

  it('下方剩余空间不足 180px 但足以容纳矮浮层时，仍紧贴锚点下方不向上顶动遮挡锚点', () => {
    const anchorRect = { top: 590, bottom: 620, left: 600, right: 632 };
    const viewportWidth = 1280;
    const viewportBottom = 760;

    // below = 760 - 620 - 14 = 126，矮浮层高度 90 可以放下
    const placed = computePopoverPlacement({
      anchorRect,
      viewportWidth,
      viewportBottom,
      scrollHeight: 90,
      offsetHeight: 90,
      offsetWidth: 240,
      alignLeft: false,
      lockedUp: undefined,
    });
    expect(placed.up).toBe(false);
    expect(placed.top).toBe(626); // r.bottom + 6，不向上顶动遮挡锚点
    expect(placed.maxHeight).toBe(126); // bottom - top - 8
  });

  it('保留水平边界夹紧与左/右对齐行为', () => {
    const nearLeft = computePopoverPlacement({
      anchorRect: { top: 100, bottom: 130, left: 20, right: 50 },
      viewportWidth: 1000,
      viewportBottom: 800,
      scrollHeight: 120,
      offsetHeight: 120,
      offsetWidth: 280,
      alignLeft: false,
      lockedUp: undefined,
    });
    expect(nearLeft.left).toBe(8);

    const alignLeftNearRight = computePopoverPlacement({
      anchorRect: { top: 100, bottom: 130, left: 900, right: 940 },
      viewportWidth: 1000,
      viewportBottom: 800,
      scrollHeight: 120,
      offsetHeight: 120,
      offsetWidth: 280,
      alignLeft: true,
      lockedUp: undefined,
    });
    expect(alignLeftNearRight.left).toBe(712); // 1000 - 280 - 8
  });

  it('GoalPopover 对 menu 与非 menu 浮层均只在初次打开时锁定方向', () => {
    const source = readFileSync(new URL('./GoalPopover.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('if (menu || up === undefined)');
    expect(source).toContain('lockedUp: up');
  });

  it('GoalCopy 浮层使用稳定宽度，切换自选树时不改变弹窗宽度', () => {
    const css = readFileSync(new URL('./goalBoard.css', import.meta.url), 'utf8');
    expect(css).toContain('.gt-board .gt-popup.gt-menu:has(.gt-copy-popover)');
    expect(css).not.toContain('.gt-popup.gt-menu:has(.gt-copy-tree-list)');
    expect(css).not.toContain('.gt-popup.gt-menu:has(.gt-copy-tree)');
  });
});
