import { describe, expect, it } from 'vitest';
import { collectMaskTargets } from './backgroundShield';

describe('background mask targets', () => {
  it('collects unique blocked hwnds in stable order', () => {
    const layers = [
      { hwnd: 9, pid: 1, process: 'a', rect: { x: 0, y: 0, width: 100, height: 100 } },
      { hwnd: 0, pid: 1, process: 'a', rect: { x: 0, y: 0, width: 100, height: 100 } },
      { hwnd: 3, pid: 2, process: 'b', rect: { x: 0, y: 0, width: 0, height: 100 } },
      { hwnd: 4, pid: 3, process: 'c', rect: { x: 0, y: 0, width: 100, height: 100 } },
      { hwnd: 9, pid: 1, process: 'a', rect: { x: 0, y: 0, width: 100, height: 100 } },
    ];
    expect(collectMaskTargets(layers, layer => layer.process !== 'c')).toEqual([9]);
  });

  it('caps mask targets at 128 windows', () => {
    const layers = Array.from({ length: 200 }, (_, i) => ({
      hwnd: i + 1,
      pid: i + 1,
      process: 'blocked',
      rect: { x: 0, y: 0, width: 100, height: 100 },
    }));
    expect(collectMaskTargets(layers, () => true)).toHaveLength(128);
  });
});
