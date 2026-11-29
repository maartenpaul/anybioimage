// Annotation rules, independent of rendering. All shape coordinates are
// level-0 image pixels; sizes named "screen" are in CSS pixels.

export const RECT_MIN_SIZE = 5;        // image px; smaller drags are discarded
export const RECT_MIN_SCREEN_PX = 4;   // and so are drags shorter than this on screen
export const POLYGON_CLOSE_PX = 15;    // screen px around the first vertex
export const POINT_HIT_PAD_PX = 5;     // screen px added to the point radius

/** Returns makeId(prefix): unique per viewer, even within one millisecond. */
export function createIdSource() {
  let n = 0;
  return (prefix) => `${prefix}${Date.now()}_${n++}`;
}

export function rectFromDrag(a, b) {
  const x0 = Math.round(Math.min(a[0], b[0]));
  const y0 = Math.round(Math.min(a[1], b[1]));
  const x1 = Math.round(Math.max(a[0], b[0]));
  const y1 = Math.round(Math.max(a[1], b[1]));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * A drag counts as a rectangle when it is more than 5 image px each way and,
 * given the zoom `scale` (screen px per image px), at least 4 screen px: zoomed
 * out, a click that slips a pixel or two would otherwise leave a speck (and
 * start a SAM run on it).
 */
export function rectIsValid(r, scale = Infinity) {
  if (!(r.width > RECT_MIN_SIZE && r.height > RECT_MIN_SIZE)) return false;
  return r.width * scale >= RECT_MIN_SCREEN_PX && r.height * scale >= RECT_MIN_SCREEN_PX;
}

export function polygonCanClose(points, cursorScreen, firstScreen) {
  if (points.length < 3) return false;
  return Math.hypot(cursorScreen[0] - firstScreen[0], cursorScreen[1] - firstScreen[1]) <= POLYGON_CLOSE_PX;
}

/** Round the vertices; drop consecutive repeats and a repeat of the first vertex at the end. */
export function commitPolygon(points) {
  const out = [];
  for (const p of points) {
    const q = { x: Math.round(p.x), y: Math.round(p.y) };
    const last = out[out.length - 1];
    if (!last || last.x !== q.x || last.y !== q.y) out.push(q);
  }
  if (out.length > 1 && out[0].x === out[out.length - 1].x && out[0].y === out[out.length - 1].y) out.pop();
  return out;
}

/** `scope` "all" shows a shape on every plane; anything else only on its own T/Z. */
export function inScope(shape, scope, t, z) {
  if (scope === 'all') return true;
  return (shape.t ?? 0) === t && (shape.z ?? 0) === z;
}

function inPolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** The shape under an image point: points first, then polygons, then rectangles. */
export function hitTest({
  points = [], polygons = [], rois = [], visible = {}, scope = 'all', t = 0, z = 0,
  pointRadius = 5, scale = 1,
}, [x, y]) {
  const shown = (s) => inScope(s, scope, t, z);
  if (visible.points !== false) {
    const tol = (pointRadius + POINT_HIT_PAD_PX) / scale;
    for (const p of points) {
      if (shown(p) && Math.hypot(p.x - x, p.y - y) <= tol) return { id: p.id, type: 'point' };
    }
  }
  if (visible.polygons !== false) {
    for (const g of polygons) {
      if (shown(g) && inPolygon(g.points || [], x, y)) return { id: g.id, type: 'polygon' };
    }
  }
  if (visible.rois !== false) {
    for (const r of rois) {
      if (shown(r) && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
        return { id: r.id, type: 'roi' };
      }
    }
  }
  return null;
}

export function removeById(list, id) {
  return (list || []).filter((item) => item.id !== id);
}
