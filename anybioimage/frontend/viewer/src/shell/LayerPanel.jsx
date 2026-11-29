// Left panel: the layer list on top, the controls of the active layer below.
import React, { useEffect, useState } from 'react';
import { MAX_CHANNELS } from '@hms-dbmi/viv';
import { formatValue, histogramPath, toDataValue } from './format.js';
import {
  IconChevronLeft, IconChevronRight, IconDownload, IconEye, IconEyeOff, IconShapes,
} from './icons.jsx';
import { setTraits, useModelTrait } from './model.js';

const SLIDER_STEPS = 1000;
const HIST_W = 256;
const HIST_H = 44;

function Eye({ on, onToggle, label }) {
  return (
    <button
      type="button"
      className={`abi-eye${on ? '' : ' abi-off'}`}
      title={on ? `Hide ${label}` : `Show ${label}`}
      aria-label={on ? `Hide ${label}` : `Show ${label}`}
      aria-pressed={on}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
    >{on ? <IconEye /> : <IconEyeOff />}</button>
  );
}

function Swatch({ color, onChange, label }) {
  return (
    <input
      type="color"
      className="abi-swatch"
      aria-label={`${label} colour`}
      title={`${label} colour`}
      value={color || '#ffffff'}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function Row({ active, onClick, children }) {
  return (
    <div
      className={`abi-row${active ? ' abi-active' : ''}`}
      role="option"
      aria-selected={active}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;      // a key on the eye button or swatch is theirs
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); }
      }}
    >{children}</div>
  );
}

const HISTOGRAM_DELAY_MS = 150;

function ChannelControls({ model, channel, listIndex, dtype, t, z, onPatch }) {
  const index = channel.index ?? listIndex;
  const histogram = useModelTrait(model, '_histogram_data');
  const source = useModelTrait(model, '_zarr_source');
  const gen = source?.gen;
  // Histogram and Auto need pixels in the kernel; a store the browser fetches by URL has none there.
  const hasKernelPixels = source?.mode === 'bridge';
  const [counts, setCounts] = useState(null);

  // Wait until T/Z has settled: the kernel reads a plane for this, which
  // should not happen for every frame of a scrub or of playback.
  useEffect(() => {
    if (!hasKernelPixels) return undefined;
    const timer = setTimeout(() => {
      setTraits(model, { _histogram_request: { channel: index, t, z, timestamp: Date.now() } });
    }, HISTOGRAM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [model, index, t, z, gen, hasKernelPixels]);
  useEffect(() => { setCounts(null); }, [index, gen]);
  useEffect(() => {
    if (!histogram) return;
    if (histogram.channel === index && histogram.counts) setCounts(histogram.counts);
    else if (histogram.channel === -1 && histogram.histograms?.[String(index)]) {
      setCounts(histogram.histograms[String(index)]);
    }
  }, [histogram, index]);

  const lo = channel.min ?? 0;
  const hi = channel.max ?? 1;
  const gap = 1 / SLIDER_STEPS;
  const path = histogramPath(counts, HIST_W, HIST_H);
  return (
    <>
      <div className="abi-ctl-head">
        <Swatch color={channel.color} label={channel.name} onChange={(color) => onPatch({ color })} />
        <span className="abi-ctl-title" title={channel.name}>{channel.name}</span>
        {hasKernelPixels && (
          <button
            type="button"
            className="abi-btn"
            title="Set the display range from this plane (0.35 to 99.65 percentile)"
            onClick={() => setTraits(model, { _auto_contrast_request: { channel: index, t, z, timestamp: Date.now() } })}
          >Auto</button>
        )}
      </div>
      {hasKernelPixels && <svg className="abi-hist" viewBox={`0 0 ${HIST_W} ${HIST_H}`} preserveAspectRatio="none" role="img"
        aria-label={`Intensity histogram of ${channel.name}`}>
        {path && <path d={path} fill={channel.color || '#ffffff'} fillOpacity="0.45" stroke="none" />}
        <line x1={lo * HIST_W} x2={lo * HIST_W} y1="0" y2={HIST_H} stroke="#dfe2e8" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        <line x1={hi * HIST_W} x2={hi * HIST_W} y1="0" y2={HIST_H} stroke="#dfe2e8" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      </svg>}
      <label className="abi-field">
        <span>Min</span>
        <input type="range" min={0} max={SLIDER_STEPS} step={1} value={Math.round(lo * SLIDER_STEPS)}
          onChange={(e) => onPatch({ min: Math.min(Number(e.target.value) / SLIDER_STEPS, hi - gap) })} />
        <output>{formatValue(toDataValue(channel, lo), dtype)}</output>
      </label>
      <label className="abi-field">
        <span>Max</span>
        <input type="range" min={0} max={SLIDER_STEPS} step={1} value={Math.round(hi * SLIDER_STEPS)}
          onChange={(e) => onPatch({ max: Math.max(Number(e.target.value) / SLIDER_STEPS, lo + gap) })} />
        <output>{formatValue(toDataValue(channel, hi), dtype)}</output>
      </label>
    </>
  );
}

function MaskControls({ mask, onPatch }) {
  const download = () => {
    const a = document.createElement('a');
    a.href = `data:image/png;base64,${mask.data}`;
    a.download = `${(mask.name || 'mask').replace(/\s+/g, '_')}.png`;
    a.click();
  };
  return (
    <>
      <div className="abi-ctl-head">
        <span className="abi-ctl-title" title={mask.name}>{mask.name}</span>
        <button type="button" className="abi-eye" title="Download as PNG" aria-label="Download mask as PNG" onClick={download}>
          <IconDownload />
        </button>
      </div>
      <label className="abi-field">
        <span>Opacity</span>
        <input type="range" min={0} max={1} step={0.05} value={mask.opacity ?? 0.5}
          onChange={(e) => onPatch({ opacity: Number(e.target.value) })} />
        <output>{Math.round((mask.opacity ?? 0.5) * 100)}%</output>
      </label>
      <label className="abi-check">
        <input type="checkbox" checked={Boolean(mask.contours)} onChange={(e) => onPatch({ contours: e.target.checked })} />
        Outlines only
      </label>
      <label className="abi-check">
        <input type="checkbox" checked={mask.color_mode === 'single'}
          onChange={(e) => onPatch({ color_mode: e.target.checked ? 'single' : 'labels' })} />
        One colour
        <Swatch color={mask.color} label={mask.name} onChange={(color) => onPatch({ color, color_mode: 'single' })} />
      </label>
    </>
  );
}

const SHAPE_KINDS = [
  ['Rectangles', 'rois_visible', 'roi_color', '_rois_data'],
  ['Polygons', 'polygons_visible', 'polygon_color', '_polygons_data'],
  ['Points', 'points_visible', 'point_color', '_points_data'],
];

function ShapesControls({ model, onClear }) {
  const values = {};
  for (const [, vis, color, data] of SHAPE_KINDS) {
    values[vis] = useModelTrait(model, vis);          // fixed list: hook order never changes
    values[color] = useModelTrait(model, color);
    values[data] = useModelTrait(model, data) || [];
  }
  const total = SHAPE_KINDS.reduce((n, k) => n + values[k[3]].length, 0);
  return (
    <>
      <div className="abi-ctl-head">
        <span className="abi-ctl-title">Shapes</span>
        <button type="button" className="abi-btn abi-danger" disabled={!total} onClick={onClear}
          title="Remove all rectangles, polygons and points">Clear all</button>
      </div>
      {SHAPE_KINDS.map(([label, vis, color, data]) => (
        <div className="abi-row" key={label} style={{ cursor: 'default' }}>
          <Eye on={values[vis] !== false} label={label.toLowerCase()} onToggle={() => setTraits(model, { [vis]: values[vis] === false })} />
          <Swatch color={values[color]} label={label} onChange={(c) => setTraits(model, { [color]: c })} />
          <span className="abi-row-name">{label}</span>
          <span className="abi-kind">{values[data].length}</span>
        </div>
      ))}
      <p className="abi-note">Pick a tool in the toolbar, or press R, G or O, to draw.</p>
    </>
  );
}

export function LayerPanel({
  model, channels, masks, shapeCount, active, onActive, collapsed, onCollapse, dtype, t, z, onClearShapes, status,
}) {
  const patchChannel = (i, patch) => setTraits(model, {
    _channel_settings: channels.map((ch, k) => (k === i ? { ...ch, ...patch } : ch)),
  });
  const patchMask = (id, patch) => setTraits(model, {
    _masks_data: masks.map((m) => (m.id === id ? { ...m, ...patch } : m)),
  });

  if (collapsed) {
    return (
      <div className="abi-side abi-collapsed">
        <div className="abi-side-head">
          <button type="button" className="abi-eye" title="Show layers" aria-label="Show layers" onClick={() => onCollapse(false)}>
            <IconChevronRight />
          </button>
        </div>
        <div className="abi-scroll" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
          <button type="button" className={`abi-eye${active === 'shapes' ? '' : ' abi-off'}`} title="Shapes" aria-label="Shapes layer"
            onClick={() => onActive('shapes')}><IconShapes /></button>
          {masks.map((m) => (
            <button type="button" key={m.id} title={m.name} aria-label={`${m.name} layer`}
              className={`abi-dot${active === `mask:${m.id}` ? ' abi-active' : ''}`}
              style={{ background: m.color || '#ff8a3d' }} onClick={() => onActive(`mask:${m.id}`)} />
          ))}
          {channels.map((ch, i) => (
            <button type="button" key={i} title={ch.name} aria-label={`${ch.name} layer`}
              className={`abi-dot${active === `ch:${i}` ? ' abi-active' : ''}`}
              style={{ background: ch.color || '#ffffff', opacity: ch.visible === false ? 0.35 : 1 }}
              onClick={() => onActive(`ch:${i}`)} />
          ))}
        </div>
      </div>
    );
  }

  const activeMask = active.startsWith('mask:') ? masks.find((m) => `mask:${m.id}` === active) : null;
  const activeCh = active.startsWith('ch:') ? Number(active.slice(3)) : -1;
  const visibleChannels = channels.filter((ch) => ch.visible !== false).length;
  return (
    <div className="abi-side">
      <div className="abi-side-head">
        <span className="abi-caps abi-grow">Layers</span>
        <button type="button" className="abi-eye abi-off" title="Hide layers" aria-label="Hide layers" onClick={() => onCollapse(true)}>
          <IconChevronLeft />
        </button>
      </div>
      <div className="abi-scroll abi-list" role="listbox" aria-label="Layers">
        <Row active={active === 'shapes'} onClick={() => onActive('shapes')}>
          <span className="abi-eye"><IconShapes /></span>
          <span className="abi-row-name">Shapes</span>
          <span className="abi-kind">{shapeCount || ''}</span>
        </Row>
        {masks.map((m) => (
          <Row key={m.id} active={active === `mask:${m.id}`} onClick={() => onActive(`mask:${m.id}`)}>
            <Eye on={m.visible !== false} label={m.name} onToggle={() => patchMask(m.id, { visible: m.visible === false })} />
            <span className="abi-row-name" title={m.name}>{m.name}</span>
            <span className="abi-kind">labels</span>
          </Row>
        ))}
        {channels.map((ch, i) => (
          <Row key={i} active={active === `ch:${i}`} onClick={() => onActive(`ch:${i}`)}>
            <Eye on={ch.visible !== false} label={ch.name} onToggle={() => patchChannel(i, { visible: ch.visible === false })} />
            <span className="abi-swatch" style={{ background: ch.color || '#ffffff' }} />
            <span className="abi-row-name" title={ch.name}>{ch.name}</span>
          </Row>
        ))}
      </div>
      <div className="abi-scroll abi-controls">
        {active === 'shapes' && <ShapesControls model={model} onClear={onClearShapes} />}
        {activeMask && <MaskControls mask={activeMask} onPatch={(p) => patchMask(activeMask.id, p)} />}
        {activeCh >= 0 && channels[activeCh] && (
          <ChannelControls model={model} channel={channels[activeCh]} listIndex={activeCh} dtype={dtype} t={t} z={z}
            onPatch={(p) => patchChannel(activeCh, p)} />
        )}
        {visibleChannels > MAX_CHANNELS && (
          <p className="abi-note">Only the first {MAX_CHANNELS} visible channels are drawn.</p>
        )}
      </div>
      {status}
    </div>
  );
}
