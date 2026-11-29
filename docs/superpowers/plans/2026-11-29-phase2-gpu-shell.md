# Phase 2: GPU Shell (layers on the left) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On `render_backend="viv"` the widget is a new React shell (layers on the left, 560 px tall) in which channels, masks, shapes, tools and SAM all work on the deck.gl canvas.

**Architecture:** The viv bundle stops importing `canvas2d-chrome.js`. A React tree (`src/shell/`) owns layout and state; one deck.gl canvas draws the Viv image plus overlay layers (masks as bitmaps, shapes as polygons/points). Tool logic lives in pure modules that map pointer positions to image pixels with plain orthographic math, so it is unit-testable without a browser. The Python model contract (traits below) is unchanged except for one new trait, `viewer_height`.

**Tech Stack:** React 18, deck.gl 9.0.38, @hms-dbmi/viv 0.17.3, esbuild, vitest; Python traitlets.

**Spec:** `docs/superpowers/specs/2026-11-29-one-gpu-viewer-design.md`

**Execution:** native (Claude). Branch `feature/gpu-shell`, stacked on `feature/chunks-every-input` (PR #21). Local commits; push and PR need Maarten's go.

## Global Constraints

- The `canvas2d` backend and `canvas2d-chrome.js` are not touched.
- Annotation data keeps its shape and stays in level-0 image pixels, integers at commit.
- No module-level mutable state in the shell; `render` returns a cleanup that unmounts React.
- Whole widget height = `viewer_height` (default 560 px); left panel 210 px, 38 px collapsed.
- All CSS classes are prefixed `abi-` and injected by the shell itself (marimo renders in a shadow root).
- Bundle cap 4 MB; rebuild `dist/viewer-bundle.js` with every frontend change.

## Model contract the shell must honour (from `canvas2d-chrome.js`, read 2026-11-29)

Every JS write is `model.set(name, value); model.save_changes()`. List/dict traits are replaced whole.

| Trait | Shape | Shell |
|---|---|---|
| `_zarr_source` | `{mode, gen, levels, labels, dtype}` or `{mode:"url", url, headers}` | read |
| `width`, `height`, `dim_t`, `dim_c`, `dim_z` | ints, level-0 | read |
| `current_t`, `current_z` | int | read/write |
| `_preview_mode` | bool | not used (bridge handles scrubbing) |
| `scenes`/`current_scene`, `plate_wells`/`current_well`, `plate_fovs`/`current_fov` | str lists / str | selects |
| `_channel_settings` | `[{index, name, color:'#rrggbb', visible, min, max, data_min, data_max, color_kind, lut, gamma}]`; `min`/`max` are 0..1 of `[data_min, data_max]` | read/write |
| `_auto_contrast_request` | `{channel, t, z, timestamp}`; Python writes new min/max into `_channel_settings` | write |
| `_histogram_request` / `_histogram_data` | `{channel, t, z, timestamp}` / `{channel, counts:[256], timestamp}` (or `channel:-1` with `histograms:{'0':[...]}`) | write / read |
| `_masks_data` | `[{id, name, data: b64 RGBA PNG (full size, one colour per label), visible, opacity, color, color_mode:'labels'|'single', contours, contour_width}]`; Python re-renders `data` when `contours` changes and on T/Z | read/write |
| `tool_mode` | `'pan'|'select'|'draw'|'polygon'|'point'` | read/write |
| `_rois_data` | `[{id:'roi_<ms>', x, y, width, height, t, z}]` | read/write |
| `_polygons_data` | `[{id:'poly_<ms>', points:[{x,y}], t, z}]` | read/write |
| `_points_data` | `[{id:'pt_<ms>', x, y, t, z}]` | read/write |
| `rois_visible`, `polygons_visible`, `points_visible`; `roi_color`, `polygon_color`, `point_color`; `point_radius` (screen px) | bool; hex; int | read/write (radius read) |
| `selected_annotation_id`, `selected_annotation_type` (`'roi'|'polygon'|'point'|''`) | str | write |
| `annotation_scope` | `'all'`, else show only shapes whose t/z match | read |
| `_delete_sam_at` | `{x, y}` | write |
| `image_visible` | bool | read |
| `_render_ready` | bool | write true once the first frame has props and view state |

SAM needs no trigger: Python observes `_rois_data` / `_points_data`, runs on new ids, and removes the prompt.

Behaviour kept: rectangle commits only when wider and taller than 5 image px; polygon closes on a click within 15 screen px of the first vertex (3+ points) or on double-click; point commits on press; select order points, polygons, rectangles; point hit radius `(point_radius + 5)` screen px; Delete/Backspace removes the selection, or the SAM label at the last empty click; Escape cancels; keys P V R G O pick tools; Clear empties the three lists and the selection; play steps T every 200 ms.

Deliberately changed (bugs or my calls): ids get a counter suffix so two shapes in one millisecond cannot collide; a double-click no longer duplicates the last polygon vertex; selection respects `annotation_scope`; `_delete_sam_at` carries a `ts` field so the same spot can be deleted twice; min/max show data values, not percent; mask rows re-render when `_masks_data` changes; global brightness/contrast and the manual resolution selector are not in the UI (spec cuts); no pixel-value readout (not in today's UI either).

## Review Focus

1. Several viewers on one page, and a cell re-run: no leaked listeners or timers, no shared state.
2. A widget shown before any image is set, and `set_image` called again later with another size.
3. Images with one channel, with more than 6 channels (Viv's limit), and with T=1 and Z=1 (no slider bar).
4. Drawing while the image is zoomed far in or out: thresholds in the right units (image px vs screen px).
5. Keyboard shortcuts must not fire while typing in an input or select.

## File structure (`anybioimage/frontend/viewer/src/`)

- `entry.js` — mount `<Viewer>`; return cleanup. No chrome import.
- `shell/geometry.js` — `screenToImage`, `imageToScreen`, `scaleOf`, `fitView`.
- `shell/tools.js` — ids, rectangle/polygon/point commit rules, hit-testing, scope filter.
- `shell/overlays.js` — deck layers for shapes, selection, in-progress shape, masks.
- `shell/format.js` — data-value formatting, histogram path.
- `shell/model.js` — `useModelTrait`, `setTraits`.
- `shell/Viewer.jsx` — layout, state, keyboard.
- `shell/Canvas.jsx` — deck.gl canvas (replaces `render/VivCanvas.jsx`), pointer handling.
- `shell/LayerPanel.jsx`, `shell/Toolbar.jsx`, `shell/DimBar.jsx`, `shell/icons.jsx`, `shell/styles.js`.

---

### Task 1: kernel support — DONE (`ab34d1054`)

Histogram, auto-contrast and SAM input read planes from the bridged source (`_bridge_plane`).

### Task 2: `viewer_height` trait

**Files:** `anybioimage/viewer.py`; `tests/test_viewer_integration.py`.

- `viewer_height = Int(560, sync)`; `BioImageViewer(viewer_height=...)` works through traitlets kwargs. `canvas_height` stays (canvas2d uses it).
- [ ] Test: default 560; kwarg sets it; canvas2d `canvas_height` default still 800. Implement. Commit.

### Task 3: pure modules

**Files:** `shell/geometry.js`, `shell/tools.js`, `shell/format.js` + `.test.js` each.

**Interfaces (produced):**
- `scaleOf(viewState) -> number` = `2 ** viewState.zoom`.
- `screenToImage(viewState, {width, height}, [sx, sy]) -> [x, y]`: `x = target[0] + (sx - width/2) / scale`, same for y (y grows downward).
- `imageToScreen(viewState, size, [x, y]) -> [sx, sy]` (inverse).
- `fitView({width, height}, imageW, imageH, margin = 0.98) -> {target:[w/2, h/2, 0], zoom}` with `zoom = log2(min(width/imageW, height/imageH) * margin)`.
- `makeId(prefix) -> string`: `${prefix}${Date.now()}_${n}` with a per-call-site counter passed in (`createIdSource()` returns the function; no module state).
- `rectFromDrag(a, b) -> {x, y, width, height}` rounded ints; `rectIsValid(r)` = width > 5 and height > 5.
- `polygonCanClose(points, cursorScreen, firstScreen)` = 3+ points and distance <= 15 screen px.
- `commitPolygon(points) -> [{x, y}]` rounded, consecutive duplicates removed.
- `inScope(shape, scope, t, z)`.
- `hitTest({points, polygons, rois, visible:{points, polygons, rois}, scope, t, z, pointRadius, scale}, [x, y]) -> {id, type} | null`, order points, polygons, rois; point tolerance `(pointRadius + 5) / scale` image px; polygon even-odd; rectangle border-inclusive.
- `formatValue(v, dtype)`: integers without decimals; floats with 3 significant digits.
- `histogramPath(counts, w, h) -> string` (SVG path of `log(c + 1)`, closed along the bottom).
- `toDataValue(ch, frac)` / `toFraction(ch, value)` using the span rule `dmax > dmin ? dmax - dmin : 1`.

- [ ] Tests first (values: `rectIsValid({width:5,height:9})` false, `{6,6}` true; `polygonCanClose` at 15 px true, 16 px false, 2 points false; `screenToImage({target:[100,50,0],zoom:1},{width:400,height:200},[200,100])` = `[100,50]` and `[0,0]` = `[0,0]`; `fitView({width:800,height:400},1000,1000)` zoom = `log2(0.4*0.98)`; hit order point over polygon over roi; scope filter; duplicate-vertex removal). Implement. Commit.

### Task 4: overlay layers

**Files:** `shell/overlays.js` + test.

- `shapeLayers({rois, polygons, points, colors, visible, scope, t, z, selected, pointRadius, draft}) -> Layer[]` using `PolygonLayer` (rectangles and polygons, stroke 2 px, fill alpha 0x33; selected: white 3 px), `ScatterplotLayer` (`radiusUnits: 'pixels'`), `PathLayer` for the in-progress polygon/rectangle. Test the data fed to each layer (ids, polygon rings, colours), not rendering.
- `maskLayers(masks, images, width, height) -> BitmapLayer[]` with `bounds: [0, height, width, 0]`, `opacity`, only visible masks; `images` maps mask id to a decoded image.
- `tintMask(image, color) -> canvas` (single-colour mode, `source-in`), browser-only, not unit-tested.
- [ ] Tests, implement, commit.

### Task 5: shell components and entry

**Files:** `shell/*.jsx`, `shell/styles.js`, `shell/model.js`, `entry.js`; delete `render/VivCanvas.jsx`; rebuild bundle.

- Layout and behaviour per the spec's sketch and the contract above. Layer rows top to bottom: Shapes, each mask, each channel. Active layer defaults to the first channel. Tools other than pan/fit show only when Shapes is active; picking a drawing key (R, G, O, V) activates Shapes.
- Canvas: view state lifted to `Viewer`; controller `{dragPan: tool === 'pan', doubleClickZoom: false, scrollZoom: true}`; pointer events on the wrapper converted with `screenToImage`; bridge-mode layer props as in phase 1; "Loading" badge when a T/Z step has not finished after 150 ms (`onViewportLoad`).
- Status: zoom %, cursor position, T/Z/visible-channel counts.
- Empty state when `_zarr_source.mode` is unset: "No image".
- More than 6 visible channels: note in the panel that only the first 6 are drawn.
- [ ] Build, vitest, commit.

### Task 6: browser verification and docs

- [ ] marimo + JupyterLab, numpy 2-channel T/Z image with a T-stack mask: layout fits 560 px; every control changes the picture; draw/select/delete each shape kind and check `rois_df` / `polygons_df` / `points_df` in Python; mask opacity/contours/colour; T/Z/play; keyboard; two viewers in one notebook; re-run the cell. Rerun `tools/perf/run.sh` (selectors `input.dim-slider`, `button.play-btn` and the `Zoom: N%` text are kept so the harness still works).
- [ ] SAM: prompt path checked with a stub model in a unit test (real SAM needs PyTorch; not installed here).
- [ ] Screenshot of the result for Maarten; update CHANGELOG, CLAUDE.md, docs; record results here.

## Results

Verified 2026-11-29 in headless Chromium with real mouse and keyboard events, marimo 0.23.8,
on a numpy 5T x 2C x 3Z x 1536 x 2048 image with a T-stack label mask.

| Check | Result |
|---|---|
| Widget height | 560 px, no inner scroll; collapsed panel 38 px |
| Rectangle by drag; drag under 5 px | 1 added in `rois_df`; none added |
| Polygon closed on first vertex; closed by double-click | each adds 1 to `polygons_df` |
| Points | 2 clicks, 2 in `points_df` |
| Select + Delete; Escape during a polygon | rectangle removed; nothing added |
| Tools follow the layer | drawing tools only with Shapes active; choosing a channel sets `tool_mode` to pan |
| Channel eye, min, max | each changes the picture; Auto writes new limits; histogram drawn |
| Mask eye, opacity, one colour | each changes the picture |
| T and Z sliders, play | picture and mask follow; play advances T |
| Wheel zoom, Fit, cursor position | 31% -> 61% -> 31%; position in image pixels |
| Empty viewer; three viewers on one page | "No image" message; key press changes the tool of the focused viewer only |
| Browser console | no errors |

Stepping benchmark (`tools/perf/run.sh`, reference array, one run): step 70 / 303 ms, revisit
68, jump 200 / 400, frame gap 41, scrub settles in 40 ms and lands right. Faster than phase 1
with the old UI (151 / 78 / 518) because the new sliders write at once instead of debouncing.
JupyterLab 4.6.6: T and Z steps about 70 ms, no console errors.

Found on the way and fixed: with a mask stack a T step took about 2 s, because
`labels_to_rgba` spent 0.7 s per plane on the kernel thread before any image tile was served.
Now 37 ms; in the browser the image follows in about 100 ms and the mask in about 450 ms.

Not verified: SAM with a real model (PyTorch not installed here; the image handed to SAM is
unit-tested), "Outlines only" in the timed run (it changed the picture in the screenshot run),
mask download, HCS plates and scenes in the new shell, cell re-run cleanup, touch input,
Firefox / Safari, "url" mode in the new shell.

Screenshots: `docs/superpowers/plans/2026-11-29-gpu-shell-screens/` in the main checkout.

### After the branch review (same day)

Checked in the browser afterwards: an HCS plate (well and FOV dropdowns switch the image), a
local OME-Zarr without a channel axis, and a remote IDR store in "url" mode all render and
respond in the new shell, no console errors.

A fresh-context review found no critical and six important issues; all six are fixed, each
with a test or a browser check:

- Enter on a layer row's eye button selected the row instead of toggling it.
- `viewer.tool_mode = "draw"` from Python was ignored unless the Shapes layer was active.
- Mask colouring was slow for negative or very large label values (1.9 s); it is now a
  per-pixel hash with the same colours, independent of the label values (about 75 ms at 3 MP).
- Outline width was not applied between touching objects; outlines now match the original
  per-object drawing exactly, also where objects touch (tested against the old code).
- At low zoom a click that slipped a few pixels left a speck rectangle (and a SAM run); a
  rectangle now also needs 4 screen pixels.
- Histogram and Auto on a store without a pyramid read full planes; they now read every n-th
  pixel, and the histogram request waits 150 ms so scrubbing and playback do not trigger it.

Also fixed: no histogram or Auto button in "url" mode (the kernel has no pixels there), no
"Loading" badge while the image layer is hidden, a rectangle draft is dropped when the pointer
is cancelled, requests for a plane the image no longer has are ignored, the Canvas2D
stylesheet is no longer loaded into the viv widget.

Deferred minors: each mask edit re-sends every mask's PNG and can race `add_mask` /
`remove_mask`; mask image decodes restart on every `_masks_data` change; the toolbar clips
below about 460 px width; the SAM composite ignores the 6-channel cap and LUT colours.
