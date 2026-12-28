import { captionInset } from './overlayLayout';

// Content size of the transparent thought overlay beside the floating ball.
export const thoughtWindowSize = { width: 252, height: 348 };

// Match launcher.css: 4 + 32 padding, 4 gap, 3 lines of 17 + 20 padding.
const slotHeight = 71;
const gap = 4;
const minHeight = 36 + slotHeight;

export function thoughtCapacity(height: number): number {
  return Math.max(1, 1 + Math.floor((height - minHeight) / (slotHeight + gap)));
}

type Bounds = { x: number; y: number; width: number; height: number };
export type ThoughtSide = 'left' | 'right';

export function ballSide(area: Bounds, ball: Bounds): ThoughtSide {
  const left = ball.x - area.x;
  const right = area.x + area.width - (ball.x + ball.width);
  return left > right ? 'left' : 'right';
}

/**
 * Aim the trail at the crown of the orb. Flip below the status label near
 * the top edge, or keep the column beside the orb on short displays.
 */
export function thoughtBounds(
  area: Bounds,
  ball: Bounds,
  size: { width: number; height: number } = thoughtWindowSize,
): Bounds & { side: ThoughtSide; below: boolean } {
  const side = ballSide(area, ball);
  const above = ball.y - area.y + 12;
  const under = area.y + area.height - ball.y - ball.height;
  const below = above < minHeight && under >= minHeight;
  const beside = !below && above < minHeight;
  const height = Math.min(size.height, beside ? area.height : below ? under : above);
  const inset = beside ? -4 : ball.width / 2 + 8;
  const desiredX = side === 'left' ? ball.x - size.width + inset : ball.x + ball.width - inset;
  const x = Math.max(area.x, Math.min(desiredX, area.x + area.width - size.width));
  const desiredY = below ? ball.y + ball.height : ball.y + (beside ? ball.height / 2 : 12) - height;
  const y = Math.max(area.y, Math.min(desiredY, area.y + area.height - height));
  return { x: Math.round(x), y: Math.round(y), width: size.width, height, side, below };
}

/** Clamp bubble hit-test rectangles reported by the overlay renderer to the window area. */
export function clampThoughtShapeRects(
  raw: unknown,
  contentWidth: number,
  contentHeight: number,
  maxRectangles = 6,
): Array<{ x: number; y: number; width: number; height: number }> {
  if (!Array.isArray(raw)) return [];
  const maxWidth = Math.max(0, Math.round(contentWidth));
  const maxHeight = Math.max(0, Math.round(contentHeight + captionInset));
  const result: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const item of raw.slice(0, maxRectangles)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { x, y, width, height } = item as Record<string, unknown>;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    if (![x, y, width, height].every(Number.isFinite)) continue;
    const left = Math.max(0, Math.round(x));
    const top = Math.max(captionInset, Math.round(y));
    const w = Math.min(maxWidth - left, Math.round(width));
    const h = Math.min(maxHeight - top, Math.round(height));
    if (w > 0 && h > 0) result.push({ x: left, y: top, width: w, height: h });
  }
  return result;
}
