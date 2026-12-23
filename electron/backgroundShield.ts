const MAX_MASK_TARGETS = 128;

export type Layer = {
  hwnd: number;
  pid: number;
  process: string;
  rect: { x: number; y: number; width: number; height: number };
};

// Native masks attach to the blocked window itself, so only the visible blocked
// HWNDs are sent to the watcher. Z-order and movement stay with Windows.
export function collectMaskTargets(
  layers: Layer[],
  blocked: (layer: Layer) => boolean,
): number[] {
  const targets = new Set<number>();
  for (const layer of layers.slice(0, 128)) {
    if (!Number.isFinite(layer.hwnd) || layer.hwnd === 0) continue;
    if (layer.rect.width <= 0 || layer.rect.height <= 0) continue;
    if (blocked(layer)) targets.add(layer.hwnd);
    if (targets.size >= MAX_MASK_TARGETS) break;
  }
  return [...targets].sort((a, b) => a - b);
}
