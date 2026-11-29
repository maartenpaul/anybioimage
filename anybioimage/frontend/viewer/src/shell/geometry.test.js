import { describe, it, expect } from 'vitest';
import { scaleOf, screenToImage, imageToScreen, fitView } from './geometry.js';

describe('geometry', () => {
  const vs = { target: [100, 50, 0], zoom: 1 };
  const size = { width: 400, height: 200 };

  it('scaleOf is 2^zoom', () => {
    expect(scaleOf({ zoom: 0 })).toBe(1);
    expect(scaleOf({ zoom: -2 })).toBe(0.25);
    expect(scaleOf(vs)).toBe(2);
  });

  it('maps the screen centre to the view target and y grows downward', () => {
    expect(screenToImage(vs, size, [200, 100])).toEqual([100, 50]);
    expect(screenToImage(vs, size, [0, 0])).toEqual([0, 0]);
    expect(screenToImage(vs, size, [400, 200])).toEqual([200, 100]);
  });

  it('imageToScreen inverts screenToImage', () => {
    for (const p of [[0, 0], [13, 77], [399, 1]]) {
      const [x, y] = screenToImage(vs, size, p);
      const back = imageToScreen(vs, size, [x, y]);
      expect(back[0]).toBeCloseTo(p[0]);
      expect(back[1]).toBeCloseTo(p[1]);
    }
  });

  it('fitView centres the image and fits the tighter side', () => {
    const v = fitView({ width: 800, height: 400 }, 1000, 1000);
    expect(v.target).toEqual([500, 500, 0]);
    expect(v.zoom).toBeCloseTo(Math.log2(0.4 * 0.98));
    const wide = fitView({ width: 800, height: 400 }, 4000, 100);
    expect(wide.zoom).toBeCloseTo(Math.log2(0.2 * 0.98));
  });

  it('fitView survives an empty container or image', () => {
    expect(Number.isFinite(fitView({ width: 0, height: 0 }, 100, 100).zoom)).toBe(true);
    expect(Number.isFinite(fitView({ width: 100, height: 100 }, 0, 0).zoom)).toBe(true);
  });
});
