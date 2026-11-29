// deck.gl layers drawn on top of the image: masks, shapes, the shape being drawn.
// World coordinates are level-0 image pixels, the same space Viv draws the image in.
import { BitmapLayer, PathLayer, PolygonLayer, ScatterplotLayer } from '@deck.gl/layers';
import { inScope } from './tools.js';

export function hexToRgba(hex, alpha = 255) {
  const clean = (hex || '#ffffff').replace('#', '');
  const n = parseInt(clean.length === 3 ? clean.replace(/./g, '$&$&') : clean, 16);
  if (Number.isNaN(n)) return [255, 255, 255, alpha];
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, alpha];
}

const FILL_ALPHA = 0x33;
const WHITE = [255, 255, 255, 255];

function polygonLayer(id, data, color) {
  return new PolygonLayer({
    id,
    data,
    getPolygon: (d) => d.ring,
    getFillColor: hexToRgba(color, FILL_ALPHA),
    getLineColor: (d) => (d.selected ? WHITE : hexToRgba(color)),
    getLineWidth: (d) => (d.selected ? 3 : 2),
    lineWidthUnits: 'pixels',
    stroked: true,
    filled: true,
    pickable: false,
    updateTriggers: { getLineColor: [color], getFillColor: [color] },
  });
}

/** Layers for committed shapes, the selection and the shape in progress (`draft`). */
export function shapeLayers({
  rois = [], polygons = [], points = [], colors = {}, visible = {}, scope = 'all', t = 0, z = 0,
  selected = { id: '', type: '' }, pointRadius = 5, draft = null,
}) {
  const shown = (s) => inScope(s, scope, t, z);
  const isSel = (s, type) => selected.type === type && selected.id === s.id;
  const layers = [];

  if (visible.rois !== false) {
    layers.push(polygonLayer('abi-rois', rois.filter(shown).map((r) => ({
      id: r.id,
      selected: isSel(r, 'roi'),
      ring: [[r.x, r.y], [r.x + r.width, r.y], [r.x + r.width, r.y + r.height], [r.x, r.y + r.height]],
    })), colors.roi));
  }
  if (visible.polygons !== false) {
    layers.push(polygonLayer('abi-polygons', polygons.filter(shown).map((g) => ({
      id: g.id,
      selected: isSel(g, 'polygon'),
      ring: (g.points || []).map((p) => [p.x, p.y]),
    })), colors.polygon));
  }
  if (visible.points !== false) {
    layers.push(new ScatterplotLayer({
      id: 'abi-points',
      data: points.filter(shown).map((p) => ({ id: p.id, selected: isSel(p, 'point'), position: [p.x, p.y] })),
      getPosition: (d) => d.position,
      getRadius: pointRadius,
      radiusUnits: 'pixels',
      getFillColor: hexToRgba(colors.point),
      getLineColor: (d) => (d.selected ? WHITE : [0, 0, 0, 160]),
      getLineWidth: (d) => (d.selected ? 3 : 1),
      lineWidthUnits: 'pixels',
      stroked: true,
      pickable: false,
      updateTriggers: { getFillColor: [colors.point] },
    }));
  }

  if (draft) {
    let path = null;
    let color = colors.roi;
    if (draft.kind === 'rect') {
      const [ax, ay] = draft.a;
      const [bx, by] = draft.b;
      path = [[ax, ay], [bx, ay], [bx, by], [ax, by], [ax, ay]];
    } else if (draft.kind === 'polygon') {
      path = draft.points.map((p) => [p.x, p.y]);
      if (draft.cursor) path.push(draft.cursor);
      color = colors.polygon;
    }
    if (path && path.length > 1) {
      layers.push(new PathLayer({
        id: 'abi-draft',
        data: [{ path }],
        getPath: (d) => d.path,
        getColor: hexToRgba(color),
        getWidth: 2,
        widthUnits: 'pixels',
        pickable: false,
      }));
    }
    if (draft.kind === 'polygon' && draft.points.length) {
      layers.push(new ScatterplotLayer({
        id: 'abi-draft-start',
        data: [{ position: [draft.points[0].x, draft.points[0].y] }],
        getPosition: (d) => d.position,
        getRadius: draft.closable ? 8 : 4,
        radiusUnits: 'pixels',
        getFillColor: draft.closable ? hexToRgba(color, 120) : hexToRgba(color),
        getLineColor: WHITE,
        getLineWidth: 1,
        lineWidthUnits: 'pixels',
        stroked: true,
        pickable: false,
        updateTriggers: { getRadius: [draft.closable], getFillColor: [draft.closable, color] },
      }));
    }
  }
  return layers;
}

/** One bitmap per visible mask. `images` maps mask id to a decoded image or canvas. */
export function maskLayers(masks, images, width, height) {
  return (masks || [])
    .filter((m) => m.visible !== false && images[m.id])
    .map((m) => new BitmapLayer({
      id: `abi-mask-${m.id}`,
      image: images[m.id],
      bounds: [0, height, width, 0],
      opacity: m.opacity ?? 0.5,
      pickable: false,
      // Label masks must not be smoothed into in-between colours.
      textureParameters: { minFilter: 'nearest', magFilter: 'nearest' },
    }));
}

/** A copy of `image` with every opaque pixel painted `color` (single-colour mask mode). */
export function tintMask(image, color) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = color || '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return canvas;
}
