import { expect, it } from 'vitest';
import { exposedWindows } from './exposedWindows';

const area = { x: -100, y: 0, width: 100, height: 100 };
const layer = (hwnd: number, rect = area) => ({ hwnd, pid: 5, process: 'test', rect });
it('clips one exposed pixel on a secondary screen and excludes covered windows', () => {
  const layers = [layer(1, { ...area, width: 99 }), layer(2), layer(3)];
  const seen: number[] = [];
  expect(exposedWindows(area, layers, w => { seen.push(w.hwnd); return w.hwnd !== 1; }))
    .toEqual([{ x: -1, y: 0, width: 1, height: 100 }]);
  expect(seen).toEqual([1, 2]);
  expect(exposedWindows(area, [layer(1), layer(2)], w => w.hwnd === 2)).toEqual([]);
});
it('keeps two windows of one process without covering a central foreground window', () => {
  const layers = [layer(1, { x: -70, y: 20, width: 40, height: 60 }),
    layer(2, { ...area, width: 50 }), layer(3)];
  const mask = exposedWindows(area, layers, w => w.hwnd !== 1);
  expect(mask.reduce((sum, r) => sum + r.width * r.height, 0)).toBe(7600);
  expect(mask.every(r => r.x + r.width <= -70 || r.x >= -30 || r.y >= 80 || r.y + r.height <= 20)).toBe(true);
});
