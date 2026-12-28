import { describe, expect, it } from 'vitest';
import { ballSide, clampThoughtShapeRects, thoughtBounds, thoughtCapacity } from './thoughtLayout';

const ball = { x: 1920 - 96 - 12, y: 400, width: 96, height: 112 };

describe('thought overlay layout', () => {
  it('球在右侧时气泡列放在左侧，靠近左边缘时改放右侧', () => {
    const area = { x: 0, y: 0, width: 1920, height: 1040 };
    const rightBall = thoughtBounds(area, ball);
    expect(rightBall.side).toBe('left');
    expect(rightBall.x + rightBall.width).toBe(ball.x + ball.width / 2 + 8);
    expect(rightBall.y + rightBall.height).toBe(ball.y + 12);

    const leftBall = thoughtBounds(area, { ...ball, x: 12, y: 400 });
    expect(leftBall.side).toBe('right');
    expect(leftBall.x).toBe(12 + ball.width / 2 - 8);
    const top = thoughtBounds(area, { ...ball, y: 0 });
    expect(top.below).toBe(true);
    expect(top.y).toBe(ball.height);
    const short = thoughtBounds({ ...area, height: 540 }, { ...ball, y: 200 });
    expect(short.y).toBe(0);
    expect(short.height).toBe(212);
    expect(short.x + short.width).toBe(ball.x + ball.width / 2 + 8);
    const preview = thoughtBounds({ ...area, height: 612 }, { ...ball, y: 250 });
    expect(preview.height).toBe(262);
    expect(thoughtCapacity(preview.height)).toBe(3);
    expect(thoughtCapacity(short.height)).toBe(2);
    expect(thoughtCapacity(rightBall.height)).toBe(4);
    const tiny = thoughtBounds({ ...area, height: 270 }, { ...ball, y: 80 });
    expect(tiny.x + tiny.width).toBeLessThan(ball.x);
  });

  it('在主屏、副屏和角落都不越出工作区', () => {
    const areas = [
      { x: 0, y: 0, width: 1280, height: 720 },
      { x: -1280, y: -200, width: 1280, height: 768 },
    ];
    for (const area of areas) {
      for (const x of [area.x + 12, area.x + area.width - 108, area.x + 100]) {
        for (const y of [area.y, area.y + area.height - 112, area.y + 200]) {
          const bounds = thoughtBounds(area, { x, y, width: 96, height: 112 });
          expect(bounds.x).toBeGreaterThanOrEqual(area.x);
          expect(bounds.y).toBeGreaterThanOrEqual(area.y);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(area.x + area.width);
          expect(bounds.y + bounds.height).toBeLessThanOrEqual(area.y + area.height);
        }
      }
    }
    expect(ballSide({ x: 0, y: 0, width: 1000, height: 800 }, { x: 100, y: 100, width: 96, height: 112 })).toBe('right');
  });

  it('钳制渲染端上报的气泡命中区，忽略非法与越界项', () => {
    expect(clampThoughtShapeRects(null, 252, 348)).toEqual([]);
    expect(clampThoughtShapeRects([
      { x: 10, y: 60, width: 100, height: 40 },
      { x: -20, y: 10, width: 500, height: 500 },
      { x: 'a', y: 30, width: 10, height: 10 },
      { x: 400, y: 60, width: 20, height: 20 },
    ], 252, 348)).toEqual([
      { x: 10, y: 60, width: 100, height: 40 },
      { x: 0, y: 24, width: 252, height: 348 },
    ]);
    expect(clampThoughtShapeRects(
      Array.from({ length: 10 }, (_, i) => ({ x: 0, y: 30, width: 10, height: 10 + i })),
      252, 348,
    )).toHaveLength(6);
  });
});
