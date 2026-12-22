export type Box = { x: number; y: number; width: number; height: number };
export type Layer = { hwnd: number; pid: number; process: string; rect: Box };

// Partition the still-visible desktop, front to back. Never widen a mask on overflow.
export function exposedWindows(area: Box, layers: Layer[], blocked: (w: Layer) => boolean) {
  let free = [area];
  const mask: Box[] = [];
  for (const layer of layers.slice(0, 128)) {
    const r = layer.rect;
    const next: Box[] = [];
    let restricted: boolean | undefined;
    for (const f of free) {
      const x = Math.max(f.x, r.x), y = Math.max(f.y, r.y);
      const right = Math.min(f.x + f.width, r.x + r.width);
      const bottom = Math.min(f.y + f.height, r.y + r.height);
      if (x >= right || y >= bottom) { next.push(f); continue; }
      restricted ??= blocked(layer);
      if (restricted) mask.push({ x, y, width: right - x, height: bottom - y });
      if (y > f.y) next.push({ ...f, height: y - f.y });
      if (bottom < f.y + f.height) next.push({ ...f, y: bottom, height: f.y + f.height - bottom });
      if (x > f.x) next.push({ x: f.x, y, width: x - f.x, height: bottom - y });
      if (right < f.x + f.width) next.push({ x: right, y, width: f.x + f.width - right, height: bottom - y });
      if (mask.length >= 512 || next.length >= 512) return mask;
    }
    free = next;
    if (!free.length) break;
  }
  return mask;
}
