// The deck.gl canvas: Viv image, masks, shapes. View state and tool state
// live in Viewer; this component loads pixel sources, reports its size and
// turns pointer events into image coordinates.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import DeckGL from '@deck.gl/react';
import { OrthographicView } from '@deck.gl/core';
import { MultiscaleImageLayer } from '@hms-dbmi/viv';

import { openOmeZarr } from '../render/pixel-sources/zarr-source.js';
import { openBridge } from '../render/pixel-sources/bridge-source.js';
import { buildImageLayerProps } from '../render/layers/buildImageLayer.js';
import { classifyLoadError } from '../util/classifyLoadError.js';
import { fitView, screenToImage } from './geometry.js';
import { maskLayers, shapeLayers, tintMask } from './overlays.js';

const LOADING_BADGE_DELAY_MS = 150;
const LOADING_GIVE_UP_MS = 8000;

function useSize(ref) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize((prev) => {
        const next = { width: Math.floor(r.width), height: Math.floor(r.height) };
        return prev.width === next.width && prev.height === next.height ? prev : next;
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** Pixel sources for the current `_zarr_source`; destroyed when it changes. */
function useSources(model, zarrSource) {
  const [state, setState] = useState({ sources: null, error: null });
  useEffect(() => {
    let cancelled = false;
    let bridge = null;
    const mode = zarrSource?.mode;
    setState({ sources: null, error: null });
    if (!mode) return undefined;
    (async () => {
      try {
        let sources;
        if (mode === 'bridge') {
          bridge = openBridge(model, zarrSource);
          sources = bridge;
        } else {
          ({ sources } = await openOmeZarr(zarrSource.url, zarrSource.headers || {}));
        }
        if (!cancelled) setState({ sources, error: null });
      } catch (e) {
        if (!cancelled) setState({ sources: null, error: classifyLoadError(e, zarrSource.url || '(kernel bridge)') });
      }
    })();
    return () => {
      cancelled = true;
      if (bridge) bridge.forEach((s) => s.destroy());
    };
  }, [model, zarrSource]);
  return state;
}

/** Decoded mask images by id; the previous image stays until the new one has loaded. */
function useMaskImages(masks) {
  const [images, setImages] = useState({});
  const loaded = useRef({});          // id -> key of the image now in `images`
  useEffect(() => {
    let cancelled = false;
    const ids = new Set((masks || []).map((m) => m.id));
    for (const id of Object.keys(loaded.current)) {
      if (!ids.has(id)) {
        delete loaded.current[id];
        setImages((prev) => { const next = { ...prev }; delete next[id]; return next; });
      }
    }
    for (const m of masks || []) {
      if (!m.data) continue;
      const single = m.color_mode === 'single';
      const key = `${m.data.length}:${m.data.slice(-48)}:${single ? m.color : ''}`;
      if (loaded.current[m.id] === key) continue;
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        loaded.current[m.id] = key;
        setImages((prev) => ({ ...prev, [m.id]: single ? tintMask(img, m.color) : img }));
      };
      img.src = `data:image/png;base64,${m.data}`;
    }
    return () => { cancelled = true; };
  }, [masks]);
  return images;
}

export function Canvas({
  model, zarrSource, imageW, imageH, channels, currentT, currentZ, imageVisible,
  viewState, onViewState, onSize, tool, masks, shapes, onPointer, cursor,
}) {
  const ref = useRef(null);
  const size = useSize(ref);
  const { sources, error } = useSources(model, zarrSource);
  const maskImages = useMaskImages(masks);
  const [loading, setLoading] = useState(false);

  useEffect(() => { onSize(size); }, [size, onSize]);

  // Fit when an image of another size arrives or when there is no view yet;
  // an image of the same size (next HCS field, same-shape array) keeps the view.
  const fitted = useRef('');
  useEffect(() => {
    if (!sources || !size.width || !size.height || !imageW || !imageH) return;
    const key = `${imageW}x${imageH}`;
    if (fitted.current === key && viewState) return;
    fitted.current = key;
    onViewState(fitView(size, imageW, imageH));
    // Not on container resize: that would undo the user's pan and zoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, imageW, imageH, size.width > 0 && size.height > 0]);

  const imageProps = useMemo(() => {
    if (!sources || !sources.length) return null;
    return buildImageLayerProps({ sources, channels: channels || [], currentT, currentZ });
  }, [sources, channels, currentT, currentZ]);

  useEffect(() => {
    if (imageProps && viewState && !model.get('_render_ready')) {
      model.set('_render_ready', true);
      model.save_changes();
    }
  }, [imageProps, viewState, model]);

  // "Loading" badge: shown when a plane has not finished 150 ms after a step.
  const selections = imageProps?.selections;
  const pending = useRef(false);
  useEffect(() => {
    if (!selections || !imageVisible) { pending.current = false; setLoading(false); return undefined; }
    pending.current = true;
    const show = setTimeout(() => { if (pending.current) setLoading(true); }, LOADING_BADGE_DELAY_MS);
    const giveUp = setTimeout(() => { pending.current = false; setLoading(false); }, LOADING_GIVE_UP_MS);
    return () => { clearTimeout(show); clearTimeout(giveUp); };
  }, [selections, imageVisible]);
  const onViewportLoad = useMemo(() => () => { pending.current = false; setLoading(false); }, []);

  const isBridge = zarrSource?.mode === 'bridge';
  const layers = useMemo(() => {
    const out = [];
    if (imageProps && imageVisible) {
      // Bridge mode: no request throttle, so every visible tile reaches the
      // kernel in one batched message, and no background layer, which would
      // fetch the whole lowest level again on every T/Z step.
      const bridgeProps = isBridge ? { maxRequests: 0, excludeBackground: true } : {};
      out.push(new MultiscaleImageLayer({
        id: 'viv-image', viewportId: 'ortho', ...imageProps, ...bridgeProps, onViewportLoad,
      }));
    }
    out.push(...maskLayers(masks, maskImages, imageW, imageH));
    out.push(...shapeLayers(shapes));
    return out;
  }, [imageProps, imageVisible, isBridge, onViewportLoad, masks, maskImages, imageW, imageH, shapes]);

  const views = useMemo(() => [new OrthographicView({
    id: 'ortho',
    controller: { dragPan: tool === 'pan', doubleClickZoom: false, scrollZoom: true, keyboard: false },
  })], [tool]);

  const emit = (type) => (event) => {
    if (!viewState || !size.width) return;
    const rect = ref.current.getBoundingClientRect();
    const screen = [event.clientX - rect.left, event.clientY - rect.top];
    onPointer({ type, screen, image: screenToImage(viewState, size, screen), event });
  };

  let body = null;
  if (!zarrSource?.mode) {
    body = <div className="abi-message">No image. Call viewer.set_image(...) to show one.</div>;
  } else if (error) {
    body = (
      <div className="abi-message abi-error"><div><strong>{error.title}</strong>{'\n'}{error.detail}</div></div>
    );
  } else if (!sources || !viewState) {
    body = <div className="abi-message">Loading…</div>;
  } else {
    body = (
      <DeckGL
        width={size.width}
        height={size.height}
        layers={layers}
        views={views}
        viewState={{ ortho: viewState }}
        onViewStateChange={({ viewState: v }) => onViewState(v)}
        useDevicePixels
        getCursor={({ isDragging }) => (tool === 'pan' ? (isDragging ? 'grabbing' : 'grab') : cursor)}
      />
    );
  }

  return (
    <div
      ref={ref}
      className="abi-stage"
      onPointerDown={emit('down')}
      onPointerMove={emit('move')}
      onPointerUp={emit('up')}
      onPointerLeave={emit('leave')}
      onPointerCancel={emit('cancel')}
      onLostPointerCapture={emit('cancel')}
      onClick={emit('click')}
      onDoubleClick={emit('dblclick')}
    >
      <div className="abi-fill">{body}</div>
      {loading && sources && <div className="abi-badge">Loading…</div>}
    </div>
  );
}
