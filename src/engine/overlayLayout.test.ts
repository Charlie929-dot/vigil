import { expect, it } from 'vitest';
import { placeWarning } from './overlayLayout';

for (const width of [360, 1440]) {
  it('folds at the work area top without chasing the pointer at width ' + width, () => {
    const area = { x: -width, y: 40, width, height: 800 };
    const home = { x: -width / 2 - 150, y: area.y, width: 300, height: 56 };
    const cursor = { x: -width / 2, y: 80 };
    const line = placeWarning(area, home, cursor, false, false);
    expect(line).toEqual({ ...home, y: 40, height: 5 });
    expect(placeWarning(area, home, cursor, true, false)).toEqual(line);
    expect(placeWarning(area, home, { ...cursor, y: 40 }, true, false)).toEqual(line);
    expect(placeWarning(area, home, { ...cursor, y: 104 }, true, false)).toEqual(line);
    expect(placeWarning(area, home, { ...cursor, y: 109 }, true, false)).toEqual(home);
    expect(placeWarning(area, home, { ...cursor, y: 39 }, true, false)).toEqual(home);
    expect(placeWarning(area, home, cursor, true, true)).toEqual(home);
  });
}
