import type { BrowserWindow, Point, Rectangle } from 'electron';

// A transparent Windows host may ignore minimize(). Only hide if the same
// request is still pending, including when restored from the taskbar.
export function minimizeWithFallback(win: BrowserWindow) {
  function cancel() {
    clearTimeout(timer);
    win.off('restore', cancel);
    win.off('closed', cancel);
  }
  const timer = setTimeout(() => {
    cancel();
    if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) win.hide();
  }, 120);
  win.once('restore', cancel);
  win.once('closed', cancel);
  win.minimize();
  return cancel;
}

export function hideToLauncher(
  win: Pick<BrowserWindow, 'isFocused' | 'hide'>,
  reason: 'minimize' | 'close' | 'blur',
) {
  if (reason === 'blur' && win.isFocused()) return false;
  win.hide();
  return true;
}

// Keep room above the ball and tag for the star halo and unread ring (about 10px beyond the button).
export const ballSize = { width: 96, height: 112 };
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

export function snapToEdge(area: Rectangle, bounds: Rectangle, threshold = 88, margin = 12): Rectangle {
  const distLeft = bounds.x - area.x;
  const distRight = area.x + area.width - (bounds.x + bounds.width);
  let targetX = bounds.x;
  if (distLeft <= threshold && distLeft <= distRight) {
    targetX = area.x + margin;
  } else if (distRight <= threshold) {
    targetX = area.x + area.width - bounds.width - margin;
  }
  return fit(area, { x: targetX, y: bounds.y }, { width: bounds.width, height: bounds.height });
}

export interface OrbTransitionVector {
  dx: number;
  dy: number;
  originX: number;
  originY: number;
}

export function finishFold(reason: 'blur' | 'close' | 'minimize', focused: boolean) {
  return reason === 'blur' && focused ? 'emerge' : 'hide';
}

export function computeBallVector(mainBounds: Rectangle, ballBounds: Rectangle): OrbTransitionVector {
  const mainCx = mainBounds.x + mainBounds.width / 2;
  const mainCy = mainBounds.y + mainBounds.height / 2;
  const ballCx = ballBounds.x + ballBounds.width / 2;
  const ballCy = ballBounds.y + ballBounds.height / 2;
  const maxDx = Math.max(240, mainBounds.width * 0.85);
  const maxDy = Math.max(200, mainBounds.height * 0.85);
  const dx = Math.round(Math.max(-maxDx, Math.min(maxDx, ballCx - mainCx)));
  const dy = Math.round(Math.max(-maxDy, Math.min(maxDy, ballCy - mainCy)));
  const originX = Math.round(
    Math.max(0, Math.min(100, ((ballCx - mainBounds.x) / Math.max(1, mainBounds.width)) * 100)),
  );
  const originY = Math.round(
    Math.max(0, Math.min(100, ((ballCy - mainBounds.y) / Math.max(1, mainBounds.height)) * 100)),
  );
  return { dx, dy, originX, originY };
}
