import type { Point, Rectangle } from 'electron';

export const ballSize = { width: 96, height: 92 };
export const panelSize = { width: 288, height: 254 };

export function fit(area: Rectangle, point: Point, size: typeof ballSize) {
  const x = Math.max(area.x, Math.min(point.x, area.x + area.width - size.width));
  const y = Math.max(area.y, Math.min(point.y, area.y + area.height - size.height));
  return { x: Math.round(x), y: Math.round(y), ...size };
}

export function panelBounds(area: Rectangle, ball: Rectangle) {
  const left = ball.x - area.x;
  const right = area.x + area.width - ball.x - ball.width;
  return fit(area, {
    x: left > right ? ball.x - panelSize.width : ball.x + ball.width,
    y: ball.y + (ball.height - panelSize.height) / 2,
  }, panelSize);
}
