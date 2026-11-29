// Number formatting and channel value mapping for the layer controls.

const FLOAT = /^float/i;

export function formatValue(v, dtype) {
  if (v === undefined || v === null || Number.isNaN(v)) return '–';
  if (!FLOAT.test(dtype || '') || Math.abs(v) >= 1000) return String(Math.round(v));
  if (v === 0) return '0';
  return String(Number(v.toPrecision(3)));
}

function spanOf(ch) {
  const lo = ch.data_min ?? 0;
  const hi = ch.data_max ?? 65535;
  return hi > lo ? hi - lo : 1;     // same rule as buildImageLayer.js
}

/** Channel `min`/`max` are fractions of [data_min, data_max]; this gives the data value. */
export function toDataValue(ch, frac) {
  return (ch.data_min ?? 0) + frac * spanOf(ch);
}

export function toFraction(ch, value) {
  return Math.min(1, Math.max(0, (value - (ch.data_min ?? 0)) / spanOf(ch)));
}

const r2 = (n) => Math.round(n * 100) / 100;

/** SVG path of a log-scaled histogram, closed along the bottom of a w x h box. */
export function histogramPath(counts, w, h) {
  if (!counts || !counts.length) return '';
  let max = 0;
  for (const c of counts) if (c > max) max = c;
  if (max <= 0) return '';
  const top = Math.log(max + 1);
  const step = w / counts.length;
  let d = `M0,${r2(h)}`;
  counts.forEach((c, i) => {
    d += `L${r2(i * step)},${r2(h - (Math.log(c + 1) / top) * h)}`;
  });
  return `${d}L${r2(w)},${r2(h)}Z`;
}
