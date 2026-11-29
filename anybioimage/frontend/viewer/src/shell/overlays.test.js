import { describe, it, expect, vi } from 'vitest';

// deck.gl does not import under node; the tests only look at the props each layer is given.
vi.mock('@deck.gl/layers', () => {
  class Layer {
    constructor(props) { this.props = props; this.id = props.id; }
  }
  return { BitmapLayer: Layer, PathLayer: Layer, PolygonLayer: Layer, ScatterplotLayer: Layer };
});

import { shapeLayers, maskLayers, hexToRgba } from './overlays.js';

const base = {
  rois: [{ id: 'r1', x: 10, y: 20, width: 30, height: 40, t: 0, z: 0 },
    { id: 'r2', x: 0, y: 0, width: 9, height: 9, t: 1, z: 0 }],
  polygons: [{ id: 'g1', points: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }], t: 0, z: 0 }],
  points: [{ id: 'p1', x: 7, y: 8, t: 0, z: 0 }],
  colors: { roi: '#ff0000', polygon: '#00ff00', point: '#0066ff' },
  visible: { rois: true, polygons: true, points: true },
  scope: 'all', t: 0, z: 0, selected: { id: '', type: '' }, pointRadius: 5, draft: null,
};
const byId = (layers) => Object.fromEntries(layers.map((l) => [l.id, l]));

describe('hexToRgba', () => {
  it('parses #rrggbb with an alpha', () => {
    expect(hexToRgba('#ff8000', 51)).toEqual([255, 128, 0, 51]);
    expect(hexToRgba(undefined, 255)).toEqual([255, 255, 255, 255]);
  });
});

describe('shapeLayers', () => {
  it('draws rectangles as 4-corner rings and polygons as their vertices', () => {
    const L = byId(shapeLayers(base));
    const rois = L['abi-rois'].props.data;
    expect(rois.map((d) => d.id)).toEqual(['r1', 'r2']);
    expect(rois[0].ring).toEqual([[10, 20], [40, 20], [40, 60], [10, 60]]);
    expect(L['abi-polygons'].props.data[0].ring).toEqual([[0, 0], [5, 0], [5, 5]]);
    expect(L['abi-points'].props.data[0].position).toEqual([7, 8]);
    expect(L['abi-points'].props.radiusUnits).toBe('pixels');
  });

  it('applies kind visibility and the T/Z scope', () => {
    const hidden = byId(shapeLayers({ ...base, visible: { ...base.visible, rois: false } }));
    expect(hidden['abi-rois']).toBeUndefined();
    const sliced = byId(shapeLayers({ ...base, scope: 'slice', t: 1 }));
    expect(sliced['abi-rois'].props.data.map((d) => d.id)).toEqual(['r2']);
    expect(sliced['abi-polygons'].props.data).toHaveLength(0);
  });

  it('marks the selected shape', () => {
    const L = byId(shapeLayers({ ...base, selected: { id: 'r1', type: 'roi' } }));
    expect(L['abi-rois'].props.data.map((d) => d.selected)).toEqual([true, false]);
    expect(L['abi-points'].props.data[0].selected).toBe(false);
  });

  it('draws an in-progress rectangle and polygon as a path', () => {
    const rect = byId(shapeLayers({ ...base, draft: { kind: 'rect', a: [0, 0], b: [10, 5] } }));
    expect(rect['abi-draft'].props.data[0].path).toEqual([[0, 0], [10, 0], [10, 5], [0, 5], [0, 0]]);
    const poly = byId(shapeLayers({
      ...base, draft: { kind: 'polygon', points: [{ x: 1, y: 1 }, { x: 4, y: 1 }], cursor: [4, 6] },
    }));
    expect(poly['abi-draft'].props.data[0].path).toEqual([[1, 1], [4, 1], [4, 6]]);
    expect(byId(shapeLayers(base))['abi-draft']).toBeUndefined();
  });
});

describe('maskLayers', () => {
  it('one bitmap per visible mask that has a decoded image, covering the image', () => {
    const masks = [{ id: 'a', visible: true, opacity: 0.4 }, { id: 'b', visible: false, opacity: 1 },
      { id: 'c', visible: true, opacity: 0 }, { id: 'd', visible: true, opacity: 1 }];
    const images = { a: {}, b: {}, c: {} };
    const layers = maskLayers(masks, images, 800, 600);
    expect(layers.map((l) => l.id)).toEqual(['abi-mask-a', 'abi-mask-c']);
    expect(layers[0].props.bounds).toEqual([0, 600, 800, 0]);
    expect(layers[0].props.opacity).toBe(0.4);
    expect(layers[1].props.opacity).toBe(0);            // opacity 0 stays 0
  });
});
