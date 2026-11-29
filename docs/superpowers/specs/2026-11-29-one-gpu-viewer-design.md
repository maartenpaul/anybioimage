# One GPU viewer: every input as chunks, layers on the left

Date: 2026-11-29. Status: approved 2026-11-29 (Maarten delegated remaining decisions, including the two proposed cuts, to Claude).
Base: `main` at `93320ccba` (v0.4.0). The main checkout is on the stale `sam3-notebook`
branch; work happens in worktrees cut from `origin/main`.

## Why

anybioimage ships two viewers in one widget, and each is half of what a user needs.

- `canvas2d` (default) has masks, annotations and SAM, but the kernel composites RGB and
  sends whole planes as tiles. It reads full YX planes on every path, so it cannot scale,
  and in marimo a first visit to a plane takes either 200 ms or about 8 s with ~1 s page
  freezes.
- `viv` (opt-in) renders raw chunks on the GPU and scales, but only accepts OME-Zarr, and
  tools, masks, SAM, Reset, shortcuts and the status bar do nothing on it.

Most open bugs sit in the canvas2d tile pipeline or at the seam between the two. Maarten
wants smooth T/Z browsing "like Fiji or napari", simpler code, and a nicer-looking widget
whose logic resembles napari (layers, tools that follow the active layer) without being a
clone. He is fine with the viewer changing as long as it gets better.

## Goals

1. One render path. Every input (numpy, bioio flat file, local OME-Zarr, remote OME-Zarr)
   reaches the browser as raw chunks and is composited on the GPU.
2. Everything that works on canvas2d today works on that path: channel controls, masks,
   rectangles / polygons / points, SAM prompts, HCS well/FOV selection, scenes.
3. Smooth stepping in marimo and JupyterLab. Targets, measured with the existing browser
   harness on a numpy 6T x 2C x 4Z x 2048x2048 uint16 array at fit-to-screen in marimo:
   - stepping one plane at a time, first pass (neighbour prefetch counts, it is what the
     user feels): median 400 ms or less, no value above 1 s;
   - jump to a plane never fetched (for example T0 to T4): median 600 ms or less;
   - revisit: median 150 ms or less;
   - no frame gap above 150 ms while stepping;
   - a rapid scrub ends on the right plane.

   How it is measured: `lib.js` / `perf.js` in
   `docs/superpowers/plans/2026-11-20-browser-smoke/` (untracked, main checkout; copy them
   into the repo's test tooling in phase 1). Latency is `watch().last`: time from setting
   the slider to the last change of the canvas. The `*_cold` passes are first visits, the
   `*_warm` passes are revisits, `maxGap` is the frame gap, `scrub*.landedCorrect` is the
   scrub check. The jump test is new.
4. New layout: layers on the left, whole widget 560 px tall by default so it fits a marimo
   cell without the "expand" click.
5. Less code: the canvas2d compositor and its caches are deleted at the end.

## Non-goals

- 3D / volume rendering.
- An HTTP side channel for chunks. Revisit only if goal 3 is missed in marimo.
- Label masks served as tiles. Masks keep today's per-plane contract (see Masks).
- New annotation types, measuring tools, editing vertices of existing shapes beyond what
  canvas2d does today.
- The Viv 0.23 / deck.gl 9.4 bump. It stays its own PR, after this work (phase 5).
- Changing the public Python API. `set_image`, `set_plate`, `add_mask`, `enable_sam`,
  `set_channel`, `channels_df`, `rois_df`, `polygons_df`, `points_df` keep their signatures
  and the annotation traitlets keep their shapes.

## Anti-goals

- A napari clone. Borrow the logic (layer list, active layer decides the tools), not the look.
- A widget taller than the marimo cell limit by default.
- Two UIs to maintain after this lands.
- Any regression in annotation data reaching Python (ids, full-resolution pixel
  coordinates, T/Z scope).

## Constraints

- Works in marimo and JupyterLab, including remote JupyterHub. No extra ports.
- marimo carries widget buffers as base64 inside JSON and drops messages sent from plain
  threads; replies must come from `marimo.Thread` workers, as the bridge already does.
- The bundle is committed and CI diffs it; the size cap is 4 MB.
- zarr stays an optional extra. Plain numpy must work on a base install.
- Scope discipline: prefer cutting a feature over carrying it half-done.

## Approaches considered

- **A. One GPU path, everything is chunks (chosen 2026-11-28).** Reuse the kernel chunk
  bridge for arrays and flat files; port tools and masks to deck.gl layers; delete canvas2d.
- **B. A plus an HTTP side channel.** A range server in the kernel bypasses marimo's base64.
  Faster in principle, but ports, auth, CORS and hub proxies, and nothing under Pyodide.
  Held in reserve.
- **C. Drop Viv, own WebGL layer on zarrita.** Full control over chunk scheduling, at the
  cost of re-implementing multichannel shaders, pyramids and dtypes.
- **D. Keep both backends, fix bugs.** Cheapest now; keeps the full-plane ceiling and the
  double maintenance.

Other viewers were surveyed (ndv / jupyter_rfb, vizarr, vitessce, neuroglancer, itkwidgets,
idetik, vole). None covers marimo + JupyterLab + annotations synced to Python + in-RAM
arrays, so there is nothing to switch to.

A was picked because a spike showed it works with a 45-line adapter (branch
`spike/numpy-bridge`, throwaway, uncommitted in `.worktrees/spike-chunks`).

### Spike result (2026-11-28, one run each, marimo 0.23.8, headless Chromium)

numpy 6T x 2C x 4Z x 2048x2048 uint16, fit-to-screen, same branch for both.

| | Viv via bridge | canvas2d |
|---|---|---|
| First visit | 835 to 1170 ms (one 1733) | 200 ms or 7.8 to 8.5 s |
| Revisit | 113 to 161 ms | 38 to 199 ms |
| Longest frame gap | 117 ms | 964 ms |
| `set_image` | 2 ms | not timed |

The kernel log of one step shows 10 chunks of 0.5 MB, each served in about 3 ms, arriving in
three waves about 350 ms apart: the browser waits for replies before asking for the next
batch. Two of the ten are a wasted background-layer fetch. On first load all ten requests
arrive within 25 ms, so the waves are a scheduling artefact. What makes one round trip take
350 ms was not traced.

## Design

### Data path (kernel)

One small interface, `ChunkSource`, is what the bridge serves. It is what the bridge already
reads from `NgffImage`: `axes`, `dtype`, `omero_channels`, `size(axis)`, and `levels`, each
with `shape`, `chunks` and slicing.

| Input | Source | Notes |
|---|---|---|
| OME-Zarr, local / fsspec / `zarr.Group` | `NgffImage` (exists) | unchanged |
| OME-Zarr over http(s) | none; browser fetches chunks | unchanged "url" mode |
| numpy, 2D to 5D | `ArraySource` (new) | no copy; level n is the strided view `[..., ::2**n, ::2**n]`; chunks `(1,1,1,512,512)`; levels added until the longer side is under 512 |
| bioio `BioImage` | `ArraySource` over the loaded array when it fits the existing 2 GB budget; otherwise a lazy source that reads one plane at a time and keeps a small plane LRU | native bioio resolution levels are used as levels when present |

- Axis interpretation for numpy stays exactly as `_set_numpy_image` does it today.
- `set_image` never copies or scans the full array. Channel ranges come from a sample of
  the lowest level: planes at t = first, middle, last, each at mid-Z. Absolute range is the
  min/max of the sample; the opening display window is its p0.5 / p99.5, so images open
  looking as they do today (the percentile window was added on purpose for brightfield
  timelapses). When an `omero` block gives a window, that wins. Dtype range is the fallback.
- Signed integers and float64 are served as float32 (existing `viv_dtype` rule).
- HCS plates and scenes select which source is attached; the selectors stay as they are.
- Browser-direct "url" mode has no kernel source, but SAM, histogram and auto-contrast need
  pixels in the kernel. For those the kernel opens the same store lazily with
  `ngff.open_image` on first use (needs the zarr extra and an fsspec http backend). Without
  them the image still displays and those controls are disabled with the install hint.

Bridge changes:

- The browser sends the visible tiles of a step in one message; the kernel answers each tile
  as it is ready. Removes the three waves.
- A step carries a sequence number. Jobs from older steps that have not started are dropped;
  newer steps are served first.
- After the visible plane is delivered, the browser asks for the neighbouring planes on the
  axis last moved (one step each side by default) so scrubbing hits the browser cache.
- No background-layer fetch; `selections` is memoised so a contrast change does not reload
  tiles.

### Frontend

One bundle, one entry. The 1,900-line `canvas2d-chrome.js` closure is replaced by small React
components (React is already in the bundle) around one deck.gl canvas.

Layout, agreed from mockups (`.superpowers/brainstorm/748371-1795944021/content/layout-v2.html`):

```
+-----------+--------------------------------------------+
| LAYERS  « | [pan] [fit]  | tools of the active layer   |
| o shapes  +--------------------------------------------+
| o nuclei  |                                            |
| o GFP  <  |                 image                      |
| o mCherry |                                            |
|-----------|                                            |
| GFP  auto |                                            |
| histogram |                                            |
| min  max  +--------------------------------------------+
| zoom/x/y  | > T ----o------ 4/10    Z --o-- 2/3        |
+-----------+--------------------------------------------+
  total height 560 px by default; left panel 210 px, collapsible to a 38 px strip
```

- Layer list, top to bottom: shapes, each mask, each channel. Each row has a visibility
  toggle and a colour. One row is active.
- Below the list: controls of the active layer. Channel: histogram, min/max, auto, colour.
  Mask: opacity, contours, colour mode. Shapes: colours per kind, clear.
- Toolbar: pan and fit always; select / rectangle / polygon / point only when the shapes
  layer is active. Drawing a rectangle or point still triggers SAM when SAM is enabled.
- T/Z sliders, play, and the well / FOV / scene selectors sit under the image.
- Status (zoom, cursor position in full-resolution pixels, pixel value) sits at the bottom
  of the left panel, and in the toolbar when the panel is collapsed.
- Size: `BioImageViewer(viewer_height=560)`, the height of the whole widget; the image area
  takes what is left. Not `height`: that traitlet is the image height in pixels and stays.
  `canvas_height` is kept as a deprecated alias for one release.
- The component returns a cleanup function: listeners, timers and caches are released when
  the cell re-runs. No module-level state, so several viewers on one page do not interact.

Overlays as deck.gl layers, in level-0 pixel coordinates (Viv's world space already is):

- rectangles and polygons: `PolygonLayer`; points: `ScatterplotLayer` with a pixel radius;
  the in-progress shape lives in component state until committed to the model.
- masks: `BitmapLayer` per visible mask, fed by today's per-plane RGBA payload.
- View state is lifted out of `VivCanvas` so tools can disable drag-pan while drawing and
  use `viewport.unproject` for cursor to image coordinates.

### Masks

Kept as today: Python renders the current plane of each mask to an RGBA image and syncs it.
Known limit, accepted for now: one texture per mask per plane, so very large planes need a
downsampled mask. Label tiles through the bridge are a later project.

### What gets deleted (phase 4)

- `backends/canvas2d.py`, `frontend/viewer/src/canvas2d-chrome.js`.
- In `mixins/image_loading.py`: slice / composite / tile / prefetch / precompute code, the
  composite, tile and slice caches, the synthetic-pyramid bookkeeping, and the traitlets
  `_tiles_data`, `_tile_request`, `_viewport_tiles`, `_use_tile_mode`, `_cache_progress`,
  `use_jpeg_tiles`, `image_data`, `_preview_mode` (roughly 850 to 900 of 1,525 lines).
- CPU compositing helpers in `utils.py` that nothing else uses.
- `render_backend=` stays accepted; `"canvas2d"` logs a deprecation note and uses the GPU path.

### Parity checklist (what phase 2 must cover)

Ported: per-channel visibility, colour, LUT, min/max, auto-contrast, histogram; mask
visibility, opacity, contours, colour mode, PNG download; rectangle / polygon / point draw,
select, delete, clear, per-kind colour and visibility, T/Z scope; SAM box and point prompts
and deleting a SAM label; T/Z sliders, play; well / FOV / scene selectors; fit / reset;
keyboard shortcuts; status line.

Proposed cuts (need Maarten's yes):
- Global brightness / contrast sliders. Per-channel min/max does the same job. The
  `image_brightness` / `image_contrast` traitlets stay as deprecated no-ops.
- Manual resolution selector. The level follows the zoom. `current_resolution` stays
  readable.

SAM reads its plane on demand from the active source instead of from `_image_array`.

## Phases

Each phase is its own plan and PR, browser-verified in marimo and JupyterLab before merge.

1. **Chunks for every input.** `ChunkSource`, `ArraySource`, bioio source, routing in
   `set_image` for `render_backend="viv"`; bridge one-wave requests, drop-stale, neighbour
   prefetch, no background layer, memoised selections. canvas2d stays the default. Exit:
   goal 3 numbers met on the viv backend.
2. **New shell with overlays.** React shell with the layout above on the viv backend:
   layer list, channel controls, sliders, selectors, status, 560 px height, teardown;
   masks, shapes, points, tools, SAM. Exit: feature parity checklist against canvas2d.
3. **Switch the default** to the GPU path. canvas2d reachable only by explicit opt-in.
4. **Delete canvas2d** and its Python pipeline; update `CLAUDE.md`, docs, the skill, CHANGELOG.
5. **Viv 0.23 / deck.gl 9.4 bump**, using the saved spike patches.

If phase 1 misses goal 3 in marimo after the one-wave change, stop and reopen approach B
before building phase 2.

## Decided by Maarten

- Approach A (2026-11-28).
- Napari-like logic, not a clone; it does not need to change a lot, it needs to look good.
- Layers on the left; the layout in `layout-v2.html`.
- The widget must fit a marimo cell without expanding.

## My calls (Claude), not yet confirmed

- Each channel is its own layer row; rectangles, polygons and points are one shapes layer.
- Tools shown depend on the active layer.
- Default height 560 px, left panel 210 px.
- React for the shell, since it is already bundled.
- Masks keep the per-plane RGBA contract in this project.
- Phase order, with the Viv bump last.
- `render_backend="canvas2d"` becomes a deprecated no-op rather than an error.
- Neighbour prefetch of one plane each side on the last-moved axis.
- Performance targets split into stepping (prefetch counts) and jump (never fetched).
- Opening contrast: p0.5 / p99.5 of a three-plane sample of the lowest level.
- Widget height argument is named `viewer_height`.
- In url mode the kernel opens the store itself for SAM / histogram / auto-contrast.

## Left to the builder

- Component and file layout of the React shell, styling details, icons.
- Wire format details of the batched tile request and the sequence number.
- Size and policy of the lazy bioio plane cache and of the browser tile cache.
- How the parity checklist is automated (the existing Playwright harness in
  `docs/superpowers/plans/2026-11-20-browser-smoke/` is the starting point).

## Known risks

- marimo throughput: the 350 ms round trip is unexplained. If one wave does not bring first
  visits under target, B is the fallback.
- Revisits are slower than canvas2d today (about 120 ms against 40 ms); the target accepts
  150 ms.
- Flat files larger than the RAM budget are read a whole plane per tile; without a native
  pyramid, zooming out on a very large flat file stays slow.
- Not tested in the spike: JupyterLab, bioio flat files, uint8 / float32, arrays above 2048 px.
- Findings from the code review that this design relies on were read from code, not
  reproduced; each phase re-checks the ones it touches.
