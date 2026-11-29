# anybioimage

Interactive anywidget for visualizing biological images in Jupyter and marimo notebooks.

## Features

- **Multi-dimensional support** - 5D images (TCZYX: Time, Channel, Z-stack, Y, X)
- **Multi-layer mask overlays** - Customizable colors, opacity, and contour rendering
- **Annotation tools** - Rectangles, polygons, and points with visibility controls
- **SAM integration** - Segment Anything Model for interactive segmentation
- **Tile-based rendering** - Viewport-aware caching: precomputes visible tiles first across all T/Z, then fills the rest off-screen
- **BioImage format support** - TIFF, OME-Zarr, and other formats via bioio
- **HCS plate support** - OME-Zarr plate visualization with well and FOV selection
- **Opt-in Viv backend** - `BioImageViewer(render_backend="viv")` renders with WebGL (deck.gl/Viv); remote http(s) OME-Zarr is fetched by the browser, everything else (local/S3/GCS OME-Zarr, numpy arrays, bioio images) goes through the kernel chunk bridge

## Project Structure

```
anybioimage/
├── __init__.py           # Public API exports
├── ngff.py                # Lenient OME-NGFF metadata reader (zarr-python 3)
├── utils.py              # Image processing helpers and color constants
├── viewer.py             # Main BioImageViewer widget (traitlets, backend selection)
├── backends/             # canvas2d.py (default) and viv.py: which frontend ESM to load
├── frontend/viewer/      # JS: src/canvas2d-chrome.js (Canvas2D UI, served raw), src/ Viv
│                         # code, dist/viewer-bundle.js (committed esbuild bundle; rebuild with
│                         # `npm run build` after editing anything in src/, CI checks it)
└── mixins/
    ├── __init__.py       # Mixin exports
    ├── image_loading.py  # Image loading, caching, and prefetching
    ├── mask_management.py # Mask layer operations
    ├── annotations.py    # Annotation data management (ROIs, polygons, points)
    ├── plate_loading.py  # HCS OME-Zarr plate loading (well/FOV selection)
    ├── zarr_bridge.py    # Kernel-side chunk bridge serving zarr tiles to Viv
    └── sam_integration.py # SAM model integration
```

## Agent skill

`skills/anybioimage/SKILL.md` (+ `references/`) tells agents how to *use* the package. When a
change alters user-facing behaviour it describes (input handling, masks, annotations,
backends, extras), update the skill in the same PR.

## Development

This project uses `uv` for package management:

```bash
uv pip install -e ".[all]"      # Recommended: all dependencies except SAM
uv pip install -e ".[zarr]"     # OME-Zarr stores, HCS plates (zarr, bioio, bioio-ome-zarr)
uv pip install -e ".[dev]"      # Development dependencies only
uv pip install -e ".[sam]"      # SAM model support (requires PyTorch)
uv pip install -e ".[complete]" # Everything including SAM
```

**Note:** Python >= 3.11 (zarr 3). The `sam` extra requires PyTorch and may not work on Python 3.13+. Use Python 3.11-3.12 for SAM features.

## Usage

```python
from anybioimage import BioImageViewer
from bioio import BioImage

# Load and display an image
viewer = BioImageViewer()
img = BioImage("image.tif")
viewer.set_image(img)
viewer
```

### HCS Plate Usage

```python
from anybioimage import BioImageViewer

viewer = BioImageViewer()
viewer.set_plate("plate.zarr")  # OME-Zarr HCS plate
viewer
```

The widget adds **Well** and **FOV** dropdown selectors. Changing the well loads its FOV list; changing the FOV loads the corresponding image with full T/Z/channel support.

**Plate traitlets:** `plate_wells`, `plate_fovs`, `current_well`, `current_fov`

## Key Classes

### BioImageViewer

The main widget class with these capabilities:

- `set_image(data)` - Load numpy array or BioImage object
- `set_plate(path)` - Load HCS OME-Zarr plate with well/FOV selection dropdowns
- `add_mask(labels, name, color, opacity)` - Add mask overlay layer
- `enable_sam(model_type)` - Enable SAM segmentation
- `rois_df`, `polygons_df`, `points_df` - Access annotation data as DataFrames

### Rendering backends

`BioImageViewer(render_backend="viv")` opts in to the Viv backend; default `canvas2d` is unchanged.

**Viv** renders in two ways, selected by `_zarr_source.mode`:
- `"url"` — `http(s)://…zarr` strings: browser-direct chunk fetch via Viv's `loadOmeZarr` (zarr v2 only; the server must allow CORS).
- `"bridge"` — local paths (`str`/`Path`), `file://`, `s3://`, `gs://` and `zarr.Group` inputs: the kernel opens the store with zarr-python 3 (v2 + v3, NGFF v0.4/v0.5) and serves per-level tiles over `model.send` (`anybioimage/mixins/zarr_bridge.py` ↔ `src/render/pixel-sources/anywidget-source.js` + `bridge-source.js`). Reads whole zarr chunk blocks once and caches every tile they contain in a byte-budgeted LRU (`viewer.bridge_cache_bytes`, default 256 MB); sibling requests for one block are de-duplicated in flight. No full-plane loads, no RAM cap.
  The same bridge serves numpy arrays (`chunk_source.ArraySource`: zero-copy, strided pyramid levels) and bioio images (`ArraySource` when they fit 2 GB, else `chunk_source.LazyPlaneSource`: one level per native resolution level, whole planes in a 256 MB LRU). Anything with `axes`, `dtype`, `omero_channels`, `size(axis)` and `levels[i].shape/.chunks/.dtype/[slices]` can be attached with `_attach_bridge`.
- Bridge requests: the browser's `BridgeClient` (`src/render/pixel-sources/bridge-client.js`) sends every tile of one tick as one `{kind:"chunks", client, seq, priority, deflate, tiles}` message. `seq` counts T/Z steps; the kernel answers queued tiles of older steps `{stale:true}` without reading them. After the visible tiles of a step arrive, the client prefetches the same tiles of the neighbouring planes on the axis last moved (priority 1, served after visible work). Replies are byte-shuffled + zlib level 1 (`enc:"zs"`) when the browser has `DecompressionStream`: marimo carries buffers as base64 in JSON over a deflating websocket at roughly 90 ms per 0.5 MB, so bytes are the cost.
- Measuring: `tools/perf/` (README there). Reference numbers (marimo, numpy 6T x 2C x 4Z x 2048² uint16, fit-to-screen): step 100 to 150 ms, revisit about 80 ms, jump to a never-fetched plane 500 to 650 ms, no frame gap over 60 ms.

**marimo threading gotcha:** marimo's runtime context is a `threading.local`, so a widget
`self.send()` from a plain worker thread is silently dropped (`MarimoComm._broadcast` swallows
`ContextNotInitializedError`). The bridge spawns its workers via `make_bridge_thread()` in
`mixins/zarr_bridge.py` — a `marimo.Thread` when a runtime context is installed on the spawning
thread, a plain daemon thread otherwise — and spawns them lazily from `_on_bridge_msg` (the kernel
thread). Any future background thread that must reach the frontend needs the same treatment.

Masks, annotation tools, SAM, histogram and auto-contrast work on Viv-rendered images (bridge mode; in `"url"` mode the kernel has no pixels, so histogram, Auto and SAM do nothing there). The kernel reads planes for them with `_bridge_plane(t, c, z, max_side=None)`. `set_image(..., storage_options=...)` / `set_plate(..., storage_options=...)` pass fsspec options (credentials, `anon`) for remote stores; `pip install anybioimage[remote]` adds s3fs + gcsfs.

**NGFF metadata** lives in one module, `anybioimage/ngff.py` (lenient v0.4 top-level / v0.5+ `ome` block parsing, `open_image → NgffImage`, plate helpers, kernel-side http probe). Spec changes go there; per-version store fixtures are in `tests/conftest.py`.

**Traitlets added for the viv backend:**
- `_render_backend` (`Unicode`, synced) — `"canvas2d"` or `"viv"`
- `_zarr_source` (`Dict`, synced) — `{mode:"url", url, headers}` or `{mode:"bridge", gen, levels:[{shape,chunks}], labels, dtype}` (`gen` changes on every attach, so two images of the same shape still trigger a reload); set by `_set_zarr_url()` / `_attach_bridge()`; on the viv backend every `set_image` call sets it
- `_render_ready` (`Bool`, synced) — flips `True` when Viv has rendered the first frame; re-armed `False` on each new zarr source
- `bridge_cache_bytes` (`Int`, not synced) — byte budget of the kernel tile cache

**Architecture:**
- Canvas2D UI lives in `anybioimage/frontend/viewer/src/canvas2d-chrome.js` and is served raw by `backends/canvas2d.py` — no build step needed.
- The viv bundle (`anybioimage/frontend/viewer/dist/viewer-bundle.js`) is built from `src/entry.js` via esbuild. It is a React shell in `src/shell/` and does not contain `canvas2d-chrome.js`:
  - `Viewer.jsx` (layout, state, keyboard, pointer-to-tool logic), `Canvas.jsx` (deck.gl: Viv image + overlay layers), `LayerPanel.jsx`, `Toolbar.jsx`, `DimBar.jsx`, `styles.js` (all CSS, `abi-` prefix, injected by the shell because marimo uses a shadow root).
  - Pure, unit-tested modules: `geometry.js` (screen <-> image pixels from deck's orthographic view state), `tools.js` (shape rules, hit-testing, ids), `overlays.js` (deck layers for shapes and masks), `format.js`.
  - Layout: layer list on the left (Shapes, masks, channels), controls of the active layer below it; drawing tools only when Shapes is active. Height = `viewer_height` trait (560).
  - Kept for the test harness: `input.dim-slider`, `button.play-btn`, `.dim-value`, and a `Zoom: N%` status text.
  - Masks are one `BitmapLayer` per mask from the per-plane RGBA PNG in `_masks_data` (nearest filtering).
- **Any edit to `src/**` requires rebuilding the bundle:**
  ```bash
  cd anybioimage/frontend/viewer && npm install && npm run build
  ```
  Commit `dist/viewer-bundle.js` afterwards — CI `bundle.yml` enforces freshness.

**Python seam:**
- `set_image(url, headers=None)` → `_set_zarr_url()` (metadata-only, no precompute) in `mixins/image_loading.py`
- `set_image(path|Group|s3://…)` → `_set_zarr_path()` → `ngff.open_image()` → `_attach_bridge()`
- Plates: `_load_plate_image()` in `mixins/plate_loading.py` uses `_set_zarr_url()` for http plates and `_attach_bridge()` for everything else on the viv backend

### Annotation Tools

- **Pan** - Navigate the image
- **Select** - Select existing annotations
- **Rectangle** - Draw bounding boxes (triggers SAM when enabled)
- **Polygon** - Draw polygon regions
- **Point** - Place point markers (triggers SAM when enabled)

## Marimo Integration

When editing marimo notebooks, only edit contents inside `@app.cell` decorators:

```python
@app.cell
def _():
    viewer = BioImageViewer()
    viewer.set_image(image_data)
    mo.ui.anywidget(viewer)
    return
```

Run `marimo check --fix` after editing to catch formatting issues.

## Testing with Playwright

Use the `playwright-cli` skill to test the widget in a real browser against a running marimo server.

### Screenshots

Store all Playwright screenshots in a temporary folder at `/tmp/anybioimage-screenshots/`. Create it at the start of a testing session and delete it when done:

```bash
mkdir -p /tmp/anybioimage-screenshots
# ... run tests, save screenshots to /tmp/anybioimage-screenshots/
rm -rf /tmp/anybioimage-screenshots
```

In playwright-cli, pass the temp path when taking screenshots:
```javascript
await page.screenshot({ path: '/tmp/anybioimage-screenshots/step-name.png' });
```

### Setup

```bash
# Start marimo server (note the access token in the URL printed to terminal)
marimo edit examples/image_notebook.py

# Open browser (use chromium, not chrome — chrome requires root to install)
playwright-cli open "http://localhost:2718?access_token=<token>" --browser=chromium
```

### Key patterns for testing anybioimage widgets

**The widget renders inside a shadow DOM** (`MARIMO-ANYWIDGET` element). Regular DOM queries won't find the canvas — use `element.shadowRoot`:

```javascript
// Find the canvas
for (const el of document.querySelectorAll('*')) {
  if (el.tagName === 'MARIMO-ANYWIDGET' && el.shadowRoot) {
    const canvas = el.shadowRoot.querySelector('canvas');
    // canvas is here
  }
}
```

**The widget output is in a scrollable container**, not `window`. Scroll it directly:

```javascript
// Scroll to widget
let parent = widgetElement.parentElement;
while (parent) {
  if (parent.scrollHeight > 2000 && parent.clientHeight < 1000) {
    parent.scrollTo(0, targetY);
    break;
  }
  parent = parent.parentElement;
}
```

**Sliders in the widget:** the T and Z sliders are `input.dim-slider` (T first, then Z; only
present when `dim_t` / `dim_z` > 1). Other `input[type="range"]` elements (per-channel
Min/Max, mask opacity) come before them, so do not select by index over all range inputs.

**Set a slider value** (React-style, needs native setter + events):

```javascript
const sliders = shadowRoot.querySelectorAll('input.dim-slider');
const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
setter.call(sliders[0], '1');  // Set T=1
sliders[0].dispatchEvent(new Event('input', { bubbles: true }));
sliders[0].dispatchEvent(new Event('change', { bubbles: true }));
```

**Measure render time** by polling canvas pixel changes:

```javascript
await page.waitForFunction(([br, bg, bb, x, y]) => {
  for (const el of document.querySelectorAll('*')) {
    if (el.tagName === 'MARIMO-ANYWIDGET' && el.shadowRoot) {
      const p = el.shadowRoot.querySelector('canvas').getContext('2d').getImageData(x, y, 1, 1).data;
      return p[0] !== br || p[1] !== bg || p[2] !== bb;
    }
  }
}, [before[0], before[1], before[2], 300, 300], { timeout: 10000, polling: 50 });
```

### Kernel restart after code changes

After modifying Python code, the marimo kernel must be restarted to pick up changes (code is loaded at kernel start):

1. Click **Restart** in the "Reconnected" banner (appears after reconnecting to an existing session)
2. Confirm in the **"Restart Kernel"** dialog that appears
3. Wait ~20s for kernel to restart and run all cells

Or use playwright:

```javascript
// Click banner Restart, then confirm dialog
await page.getByTestId('restart-session-button').click();
// Dialog appears — find Restart after Cancel
const buttons = await page.locator('button').all();
let cancelFound = false;
for (const btn of buttons) {
  const text = await btn.textContent();
  if (text?.trim() === 'Cancel') { cancelFound = true; continue; }
  if (cancelFound && text?.trim() === 'Restart') { await btn.click(); break; }
}
await page.waitForTimeout(20000);  // wait for cells to run
```

### Caching architecture

**Python side (image_loading.py):**
- `_full_array`: full TCZYX numpy array in RAM if ≤2GB (avoids per-slice zarr I/O); sized using actual `img.dtype.itemsize` (not assumed uint16)
- `_composite_cache`: `(t, z, res)` → uint8 RGB array; size is dynamic — set in `_set_bioimage` to fit as many T×Z composites as 512 MB allows (up to 1024), recalculated on resolution/scene change
- `_composite_cache_lock`: `threading.Lock()` — guards cache writes during parallel precompute
- `_tile_cache`: `(t, z, tx, ty, res)` → `{w, h, data: base64[, fmt: "jpeg"]}`, max 2048 entries FIFO
- `_tile_cache_lock`: `threading.Lock()` — guards tile cache writes
- `_pyramid`: list of TCZYX arrays (or `None` placeholders) for synthetic pyramid levels; built in `_set_bioimage` for flat files (TIFF, CZI, ND2) that have no native resolution levels; levels materialised on first access via `_get_pyramid_level(level)`
- `_pyramid_has_native`: `True` when the BioImage has native resolution levels (OME-Zarr pyramids); `False` for flat files using the synthetic pyramid
- **Channel range computation**: `_compute_channel_ranges` (remote) and `_compute_channel_ranges_from_array` (in-RAM) return `(abs_min, abs_max, display_lo, display_hi)` per channel. `abs_min`/`abs_max` = true data range (no clipping); `display_lo`/`display_hi` = percentile-based initial display window (p1/p99 for remote samples, p0.5/p99.5 for full in-RAM array). This fixes brightfield channels in timelapses where intensity varies across T — cells that are darker than the sampled-percentile threshold no longer clip to black.
- `_precompute_all_composites(cancel_event)`: background task, two-pass, **parallel** (4 workers via `ThreadPoolExecutor`):
  - **Pass 1** — viewport tiles only, all T/Z slices sorted by Manhattan distance from current position. Makes Z/T scrubbing instant at the current zoom/pan.
  - **Pass 2** — off-screen tiles for all slices. Fills the full cache in the background.
- Restarts on: `set_image()`, channel settings change, viewport change (pan/zoom settles after 300ms)
- `_viewport_tiles` traitlet: JS sends `{tx0, ty0, tx1, ty1}` tile range; Python uses it to scope Pass 1
- `_viewport_tiles_all_cached(t, z)`: returns True when every viewport tile for (t,z) is in `_tile_cache` — used by `_update_slice()` to skip sending a thumbnail when tiles are already ready
- `use_jpeg_tiles` traitlet (default `False`): opt-in JPEG encoding for tiles (~15–25 KB vs ~349 KB RGBA); useful for remote JupyterHub. Toggle with `viewer.use_jpeg_tiles = True`.

**Synthetic pyramid (`_pyramid`) — flat file zoom-out performance:**
- Built automatically in `_set_bioimage` when the image has no native resolution levels
- Level 0 = `_full_array` (full resolution); levels 1 and 2 are `None` until first access (step ×2, ×4)
- `_get_pyramid_level(level)` materialises on demand: `full_array[:, :, :, ::step, ::step]`
- `_on_resolution_change` detects synthetic vs native and dispatches accordingly
- **Coordinates stay level 0.** A level change never touches `width`/`height`: shapes, masks, SAM prompts and the frontend's coordinate system are full-resolution pixels. `_on_resolution_change` sets `_level_shape = [h, w, level]` (`[]` at level 0); `_level_hw()` gives the level's size for the tile grid. JS (`levelGrid()`) cuts the tile grid in level pixels and scales each tile by `width / levelW`; it requests no tiles until `_level_shape[2] == current_resolution` (`levelReady()`).
- Native pyramids switch level on a private copy of the caller's `BioImage` (`_private_bioimage`: shallow copy + copied reader), so the caller's `img` keeps its level.
- `_clear_caches` resets materialised levels 1+ but preserves `_full_array`
- JS auto-pyramid selection (already in `_esm`) picks the right level from zoom scale — works for both native and synthetic pyramids

**`_update_slice()` fast path:**
When `_viewport_tiles_all_cached(t, z)` is True, `_update_slice()` returns immediately without sending `image_data`. This means:
- No thumbnail PNG is encoded or transferred
- No `loadBaseImage` fires in JS
- `change:current_t/z` triggers `renderCanvas()` directly
- `requestTiles()` finds all tiles in `tileCache` and sends nothing
- Result: **instant render from JS cache, zero round-trips**

**JS side (viewer.py `_esm`):**
- `tileCache`: `Map<key, ImageBitmap>`, max 4096 entries, true LRU (delete+re-insert on `getTile()`)
- `pendingTiles`: `Set<key>` prevents duplicate in-flight requests
- `getVisibleTiles()`: computes only tiles intersecting current viewport (scale/translateX/translateY)
- `requestTiles()`: debounced 30ms — coalesces rapid slider calls into one websocket message
- `reportViewport()`: debounced 300ms after pan/zoom ends, sends tile range to Python to restart precompute
- `decodeRawTile`: base64 via `Uint8Array.fromBase64` (fallback: preallocated `charCodeAt` loop; the old `Uint8ClampedArray.from(binary, callback)` cost ~20 ms per tile); handles `fmt: "jpeg"` via `createImageBitmap(new Blob([bytes], {type: "image/jpeg"}))`
- Tile requests are single-flight: one `_tile_request` in flight (writing it twice back-to-back loses one in marimo), visible plane first, prefetch of one adjacent plane only when idle. Each request carries an `id` that Python echoes as `_tiles_data._req`; unanswered requests are released after 15 s; replies made before `clearTileCache` are dropped.

**Thumbnail (baseImage):**
- Sent as PNG with `compress_level=1` (~16ms vs 81ms for default level 6) on cold T/Z navigation
- Drawn as canvas background while high-res tiles load — prevents blank canvas
- Tiles overdraw it at full resolution as they arrive
- Skipped entirely when viewport tiles are already cached (fast path above)

**Remote zarr precompute (`_precompute_composites_remote`):**
- Axis-aware: scrubs T or Z only (whichever dimension the user last moved)
- 4 parallel workers; each pair uses parallel channel fetching → 4×C concurrent S3 GETs
- Sorted nearest-first so the most useful frames arrive first

### Expected performance (image.zarr, 10T×3Z×2048×2048)

Measured 2026-11-22 in headless Chromium (Radeon 780M), marimo 0.25.2, canvas 1059×800 at
fit-to-screen (64 full-resolution tiles visible; the pyramid level is only chosen on wheel zoom).
Raw results: `docs/superpowers/plans/2026-11-22-*-verify/` in the main checkout (untracked).

- T/Z step to a plane already in the browser: ~50–60 ms, no long frames.
- First visit to a plane the browser has not received: ~1.4 s median (0.8–2.1 s), dominated by
  the kernel → page round trip of ~22 MB of base64 raw-RGBA tiles; marimo's server spends
  ~1.4 s compressing each such message (permessage-deflate). JupyterLab transports it in ~0.2 s.
  Planes already prefetched (adjacent T/Z) show in ~50 ms.
- While a plane loads, the previous picture is dimmed with a "Loading T x/y" badge after 150 ms.
- Small images (< 1 MP, no tiles): ~50–60 ms per step.

**Canvas filter rule:** never set `ctx.filter` around per-tile `drawImage` calls. In Chrome a
filter costs ~8 ms per draw even when it is the identity (64 tiles: 507 ms vs 5.8 ms). With
brightness/contrast set, `renderCanvas` draws the image into an offscreen layer and applies the
filter once (~20 ms).

**Known gaps (next steps):** binary tile transport instead of base64 JSON, compressed (lossless
PNG) tiles by default, choosing the pyramid level at fit-to-screen.

**Flat TIFF/CZI at fit-to-screen (synthetic pyramid level 2, 512×512):**
- Composite is 16× smaller → ~0.4ms vs ~6ms per slice
- Pass 1 precompute for 30 T/Z pairs: ~12ms vs ~180ms at full resolution
