import { describe, it, expect } from 'vitest';
import {
  createIdSource, rectFromDrag, rectIsValid, polygonCanClose, commitPolygon, inScope, hitTest, removeById,
} from './tools.js';

describe('ids', () => {
  it('never repeats, even within one millisecond', () => {
    const makeId = createIdSource();
    const ids = new Set(Array.from({ length: 200 }, () => makeId('roi_')));
    expect(ids.size).toBe(200);
    expect([...ids][0]).toMatch(/^roi_\d+_\d+$/);
  });
});

describe('rectangle', () => {
  it('normalises a drag in any direction to rounded ints', () => {
    expect(rectFromDrag([10.4, 20.6], [3.2, 40.1])).toEqual({ x: 3, y: 21, width: 7, height: 19 });
  });
  it('is valid only when wider and taller than 5 image px', () => {
    expect(rectIsValid({ width: 5, height: 9 })).toBe(false);
    expect(rectIsValid({ width: 9, height: 5 })).toBe(false);
    expect(rectIsValid({ width: 6, height: 6 })).toBe(true);
  });
  it('zoomed out, a hand jitter of a few screen px is not a rectangle', () => {
    // 10 image px at 31% zoom is 3 screen px: a click that slipped, not a drag.
    expect(rectIsValid({ width: 10, height: 10 }, 0.31)).toBe(false);
    expect(rectIsValid({ width: 13, height: 13 }, 0.31)).toBe(true);     // 4 screen px
    expect(rectIsValid({ width: 6, height: 6 }, 8)).toBe(true);
  });
});

describe('polygon', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  it('can close within 15 screen px of the first vertex with 3+ points', () => {
    expect(polygonCanClose(pts, [15, 0], [0, 0])).toBe(true);
    expect(polygonCanClose(pts, [16, 0], [0, 0])).toBe(false);
    expect(polygonCanClose(pts.slice(0, 2), [0, 0], [0, 0])).toBe(false);
  });
  it('commit rounds and drops repeated consecutive vertices', () => {
    expect(commitPolygon([{ x: 0.4, y: 0 }, { x: 10, y: 0.2 }, { x: 10.3, y: 0 }, { x: 5, y: 9.6 }, { x: 0, y: 0.1 }]))
      .toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 10 }]);
  });
});

describe('scope', () => {
  it('"all" shows everything; anything else needs matching t and z', () => {
    const s = { t: 1, z: 2 };
    expect(inScope(s, 'all', 0, 0)).toBe(true);
    expect(inScope(s, 'slice', 1, 2)).toBe(true);
    expect(inScope(s, 'slice', 1, 0)).toBe(false);
    expect(inScope({}, 'slice', 0, 0)).toBe(true);     // shapes without t/z belong to plane 0
  });
});

describe('hitTest', () => {
  const base = {
    points: [{ id: 'p1', x: 50, y: 50, t: 0, z: 0 }],
    polygons: [{ id: 'g1', points: [{ x: 40, y: 40 }, { x: 80, y: 40 }, { x: 60, y: 90 }], t: 0, z: 0 }],
    rois: [{ id: 'r1', x: 0, y: 0, width: 100, height: 100, t: 0, z: 0 }],
    visible: { points: true, polygons: true, rois: true },
    scope: 'all', t: 0, z: 0, pointRadius: 5, scale: 1,
  };
  it('prefers points, then polygons, then rectangles', () => {
    expect(hitTest(base, [52, 52])).toEqual({ id: 'p1', type: 'point' });
    expect(hitTest(base, [70, 45])).toEqual({ id: 'g1', type: 'polygon' });
    expect(hitTest(base, [5, 95])).toEqual({ id: 'r1', type: 'roi' });
    expect(hitTest(base, [150, 150])).toBe(null);
  });
  it('point tolerance is (radius + 5) screen px, so it shrinks in image px when zoomed in', () => {
    expect(hitTest(base, [59, 50])).toEqual({ id: 'p1', type: 'point' });
    expect(hitTest({ ...base, scale: 4 }, [59, 50]).type).toBe('polygon');
  });
  it('rectangle border counts as inside', () => {
    expect(hitTest({ ...base, points: [], polygons: [] }, [100, 100])).toEqual({ id: 'r1', type: 'roi' });
  });
  it('skips hidden kinds and shapes outside the scope', () => {
    expect(hitTest({ ...base, visible: { ...base.visible, points: false } }, [52, 52]).type).toBe('polygon');
    expect(hitTest({ ...base, scope: 'slice', t: 3 }, [52, 52])).toBe(null);
  });
});

describe('removeById', () => {
  it('returns a new list without the id', () => {
    const list = [{ id: 'a' }, { id: 'b' }];
    expect(removeById(list, 'a')).toEqual([{ id: 'b' }]);
    expect(list).toHaveLength(2);
  });
});
