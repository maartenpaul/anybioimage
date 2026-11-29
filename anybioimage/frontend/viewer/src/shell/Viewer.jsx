// The viv-backend widget: layer panel on the left, toolbar, canvas and T/Z bar on the right.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas } from './Canvas.jsx';
import { DimBar } from './DimBar.jsx';
import { LayerPanel } from './LayerPanel.jsx';
import { Toolbar } from './Toolbar.jsx';
import { fitView, imageToScreen, scaleOf } from './geometry.js';
import { createStore, setTraits, useModelTrait, useStore } from './model.js';
import { CSS } from './styles.js';
import {
  commitPolygon, createIdSource, hitTest, polygonCanClose, rectFromDrag, rectIsValid, removeById,
} from './tools.js';

const KEY_TOOLS = { p: 'pan', v: 'select', r: 'draw', g: 'polygon', o: 'point' };
const DATA_TRAIT = { roi: '_rois_data', polygon: '_polygons_data', point: '_points_data' };
const CURSORS = { select: 'default', draw: 'crosshair', polygon: 'crosshair', point: 'crosshair' };

/** Zoom and cursor position in image pixels. T and Z are shown by the sliders. */
function Status({ cursorStore, zoom }) {
  const pos = useStore(cursorStore);
  return (
    <div className="abi-status" aria-live="off">
      <span>Zoom: {zoom === null ? '–' : `${Math.round(zoom * 100)}%`}</span>
      <span>{pos ? `x ${pos[0]}  y ${pos[1]}` : 'x –  y –'}</span>
    </div>
  );
}

export function Viewer({ model }) {
  const zarrSource = useModelTrait(model, '_zarr_source');
  const imageW = useModelTrait(model, 'width') || 0;
  const imageH = useModelTrait(model, 'height') || 0;
  const t = useModelTrait(model, 'current_t') || 0;
  const z = useModelTrait(model, 'current_z') || 0;
  const channels = useModelTrait(model, '_channel_settings') || [];
  const masks = useModelTrait(model, '_masks_data') || [];
  const rois = useModelTrait(model, '_rois_data') || [];
  const polygons = useModelTrait(model, '_polygons_data') || [];
  const points = useModelTrait(model, '_points_data') || [];
  const roisVisible = useModelTrait(model, 'rois_visible');
  const polygonsVisible = useModelTrait(model, 'polygons_visible');
  const pointsVisible = useModelTrait(model, 'points_visible');
  const roiColor = useModelTrait(model, 'roi_color');
  const polygonColor = useModelTrait(model, 'polygon_color');
  const pointColor = useModelTrait(model, 'point_color');
  const pointRadius = useModelTrait(model, 'point_radius') || 5;
  const scope = useModelTrait(model, 'annotation_scope') || 'all';
  const toolMode = useModelTrait(model, 'tool_mode') || 'pan';
  const selectedId = useModelTrait(model, 'selected_annotation_id') || '';
  const selectedType = useModelTrait(model, 'selected_annotation_type') || '';
  const imageVisible = useModelTrait(model, 'image_visible') !== false;
  const viewerHeight = useModelTrait(model, 'viewer_height') || 560;

  const [viewState, setViewState] = useState(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [active, setActive] = useState('ch:0');
  const [collapsed, setCollapsed] = useState(false);
  const [draft, setDraft] = useState(null);
  const cursorStore = useMemo(() => createStore(null), []);
  const makeId = useMemo(() => createIdSource(), []);
  const lastEmptyClick = useRef(null);
  const rootRef = useRef(null);

  // The active layer must exist; fall back to the first channel, then to shapes.
  useEffect(() => {
    const exists = active === 'shapes'
      || (active.startsWith('ch:') && Number(active.slice(3)) < channels.length)
      || masks.some((m) => `mask:${m.id}` === active);
    if (!exists) setActive(channels.length ? 'ch:0' : 'shapes');
  }, [active, channels.length, masks]);

  // A drawing tool chosen from Python (viewer.tool_mode = "draw") brings the shapes layer forward.
  useEffect(() => {
    if (toolMode !== 'pan') setActive('shapes');
    setDraft(null);
  }, [toolMode]);

  const shapesActive = active === 'shapes';
  const tool = shapesActive ? toolMode : 'pan';

  const chooseTool = useCallback((mode) => {
    setDraft(null);
    if (mode !== 'pan') setActive('shapes');
    setTraits(model, { tool_mode: mode });
  }, [model]);

  const chooseLayer = useCallback((id) => {
    setActive(id);
    if (id !== 'shapes') {
      setDraft(null);
      if (model.get('tool_mode') !== 'pan') setTraits(model, { tool_mode: 'pan' });
    }
  }, [model]);

  const select = useCallback((hit) => setTraits(model, {
    selected_annotation_id: hit ? hit.id : '', selected_annotation_type: hit ? hit.type : '',
  }), [model]);

  const deleteSelected = useCallback(() => {
    if (selectedId && DATA_TRAIT[selectedType]) {
      const trait = DATA_TRAIT[selectedType];
      setTraits(model, {
        [trait]: removeById(model.get(trait), selectedId),
        selected_annotation_id: '',
        selected_annotation_type: '',
      });
    } else if (lastEmptyClick.current) {
      // Nothing selected: remove the SAM label under the last empty click.
      setTraits(model, { _delete_sam_at: { ...lastEmptyClick.current, ts: Date.now() } });
      lastEmptyClick.current = null;
    }
  }, [model, selectedId, selectedType]);

  const clearShapes = useCallback(() => {
    setDraft(null);
    setTraits(model, {
      _rois_data: [], _polygons_data: [], _points_data: [], selected_annotation_id: '', selected_annotation_type: '',
    });
  }, [model]);

  const fit = useCallback(() => {
    if (size.width && imageW) setViewState(fitView(size, imageW, imageH));
  }, [size, imageW, imageH]);

  const clamp = useCallback(([x, y]) => [
    Math.min(Math.max(x, 0), imageW), Math.min(Math.max(y, 0), imageH),
  ], [imageW, imageH]);

  const finishPolygon = useCallback((pts) => {
    const ring = commitPolygon(pts);
    setDraft(null);
    if (ring.length < 3) return;
    setTraits(model, { _polygons_data: [...(model.get('_polygons_data') || []), { id: makeId('poly_'), points: ring, t, z }] });
  }, [model, makeId, t, z]);

  const onPointer = useCallback(({ type, screen, image, event }) => {
    const inside = image[0] >= 0 && image[1] >= 0 && image[0] <= imageW && image[1] <= imageH;
    if (type === 'leave') { cursorStore.set(null); return; }
    if (type === 'cancel') { setDraft((d) => (d?.kind === 'rect' ? null : d)); return; }
    if (type === 'move') cursorStore.set(inside ? [Math.round(image[0]), Math.round(image[1])] : null);
    if (tool === 'pan' || (event.button !== undefined && event.button > 0)) return;
    const p = clamp(image);

    if (tool === 'point' && type === 'down') {
      setTraits(model, {
        _points_data: [...(model.get('_points_data') || []), { id: makeId('pt_'), x: Math.round(p[0]), y: Math.round(p[1]), t, z }],
      });
    } else if (tool === 'select' && type === 'down') {
      const hit = hitTest({
        points, polygons, rois, scope, t, z, pointRadius, scale: scaleOf(viewState),
        visible: { points: pointsVisible, polygons: polygonsVisible, rois: roisVisible },
      }, image);
      select(hit);
      lastEmptyClick.current = hit || !inside ? null : { x: Math.round(image[0]), y: Math.round(image[1]) };
    } else if (tool === 'draw') {
      if (type === 'down') {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setDraft({ kind: 'rect', a: p, b: p });
      } else if (type === 'move' && draft?.kind === 'rect') {
        setDraft({ ...draft, b: p });
      } else if (type === 'up' && draft?.kind === 'rect') {
        const rect = rectFromDrag(draft.a, p);
        setDraft(null);
        if (rectIsValid(rect, scaleOf(viewState))) {
          setTraits(model, { _rois_data: [...(model.get('_rois_data') || []), { id: makeId('roi_'), ...rect, t, z }] });
        }
      }
    } else if (tool === 'polygon') {
      const pts = draft?.kind === 'polygon' ? draft.points : [];
      const closable = pts.length >= 3
        && polygonCanClose(pts, screen, imageToScreen(viewState, size, [pts[0].x, pts[0].y]));
      if (type === 'move' && pts.length) {
        setDraft({ kind: 'polygon', points: pts, cursor: p, closable });
      } else if (type === 'click') {
        if (closable) finishPolygon(pts);
        else setDraft({ kind: 'polygon', points: [...pts, { x: p[0], y: p[1] }], cursor: p, closable: false });
      } else if (type === 'dblclick' && pts.length >= 3) {
        finishPolygon(pts);
      }
    }
  }, [tool, draft, viewState, size, imageW, imageH, clamp, cursorStore, model, makeId, t, z, select, finishPolygon,
    points, polygons, rois, scope, pointRadius, pointsVisible, polygonsVisible, roisVisible]);

  const onKeyDown = (e) => {
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (KEY_TOOLS[key]) {
      chooseTool(KEY_TOOLS[key]);
    } else if (key === 'Escape') {
      setDraft(null);
      lastEmptyClick.current = null;
      if (selectedId) select(null);
    } else if (key === 'Delete' || key === 'Backspace') {
      deleteSelected();
    } else {
      return;
    }
    e.preventDefault();
  };

  const shapes = useMemo(() => ({
    rois, polygons, points, scope, t, z, pointRadius, draft,
    colors: { roi: roiColor, polygon: polygonColor, point: pointColor },
    visible: { rois: roisVisible, polygons: polygonsVisible, points: pointsVisible },
    selected: { id: selectedId, type: selectedType },
  }), [rois, polygons, points, scope, t, z, pointRadius, draft, roiColor, polygonColor, pointColor,
    roisVisible, polygonsVisible, pointsVisible, selectedId, selectedType]);

  const status = <Status cursorStore={cursorStore} zoom={viewState ? scaleOf(viewState) : null} />;
  return (
    <div
      ref={rootRef}
      className="abi-root"
      style={{ height: viewerHeight }}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={() => rootRef.current?.focus({ preventScroll: true })}
    >
      <style>{CSS}</style>
      <LayerPanel
        model={model}
        channels={channels}
        masks={masks}
        shapeCount={rois.length + polygons.length + points.length}
        active={active}
        onActive={chooseLayer}
        collapsed={collapsed}
        onCollapse={setCollapsed}
        dtype={zarrSource?.dtype}
        t={t}
        z={z}
        onClearShapes={clearShapes}
        status={status}
      />
      <div className="abi-main">
        <Toolbar
          tool={tool}
          shapesActive={shapesActive}
          hasSelection={Boolean(selectedId)}
          onTool={chooseTool}
          onFit={fit}
          onDelete={deleteSelected}
        >{collapsed && status}</Toolbar>
        <Canvas
          model={model}
          zarrSource={zarrSource}
          imageW={imageW}
          imageH={imageH}
          channels={channels}
          currentT={t}
          currentZ={z}
          imageVisible={imageVisible}
          viewState={viewState}
          onViewState={setViewState}
          onSize={setSize}
          tool={tool}
          masks={masks}
          shapes={shapes}
          onPointer={onPointer}
          cursor={CURSORS[tool] || 'default'}
        />
        <DimBar model={model} />
      </div>
    </div>
  );
}
