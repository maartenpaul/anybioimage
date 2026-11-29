# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Viv backend: numpy arrays and bioio images (TIFF, CZI, ND2, ...) now render through the kernel
  chunk bridge instead of falling back to Canvas2D. `set_image(array)` no longer copies or
  precomputes anything; images over 2 GB stay lazy and are read a plane at a time.
- Viv backend: stores and arrays without OMERO metadata open with a p0.5 / p99.5 contrast window
  taken from a small sample, like the Canvas2D backend.

### Added
- Viv backend: new widget layout. A layer list on the left (Shapes, each mask, each channel)
  with the active layer's controls below it; drawing tools appear in the toolbar when the
  Shapes layer is active. The whole widget is `viewer_height` tall (default 560 px), so it
  fits a marimo cell without expanding the output.
- Viv backend: masks, rectangles, polygons, points, selection and deletion, SAM prompts,
  histograms and Auto contrast now work on Viv-rendered images (numpy, bioio, local and
  `s3://` / `gs://` OME-Zarr). Min / max are shown in data values.

### Changed
- Mask colouring (`labels_to_rgba`) is a table lookup instead of a loop over labels: 37 ms
  instead of 680 ms for a 1536 x 2048 plane with 40 labels, outlines 63 ms instead of
  seconds and without scipy. Colours are unchanged. This removes most of the wait when
  stepping through T or Z with a mask stack, on both backends.

### Fixed
- Viv backend: loading a second image with the same shape and dtype (or switching between HCS
  fields of the same size) no longer keeps showing tiles of the previous image.
- Viv backend: float images whose values span less than 1 no longer render nearly black.

### Changed
- Viv chunk bridge is faster when stepping through T and Z, most of all in marimo: the visible
  tiles of a step go to the kernel in one message, steps you scrubbed past are skipped, the
  neighbouring planes are fetched ahead, and tiles are compressed on the way to the browser.
  Measured in marimo on a 6T x 2C x 4Z x 2048 x 2048 uint16 array: 100 to 150 ms per step
  (Canvas2D: about 210 ms, with 6 to 7 s outliers), no page freezes.
- Changing a channel's contrast or colour on the Viv backend no longer reloads the tiles.

## [0.4.0] - 2026-11-22

### Added
- Mask colour mode: `add_mask(color=...)` or the layers-panel swatch draws the whole mask in one
  colour; by default each label keeps its own colour. New "Single colour" checkbox in the panel.
- Masks can follow the T/Z sliders: `add_mask` accepts a (T, Y, X), (Z, Y, X) or (T, Z, Y, X)
  label stack (or TCZYX with one channel) and shows the frame for the current position.
  `dims="TYX"` / `"ZYX"` resolves images with as many time points as z-planes.
- `viewer.set_channel(i, name=, color=, visible=, contrast_limits=(low, high))` and
  `viewer.channels_df`: public channel API, contrast limits in data values.
- Opt-in `render_backend="viv"`: remote OME-Zarr rendered via WebGL2 with
  browser-direct chunk fetch (no Python tile round-trips). Main UI unchanged.
- `set_image(url, headers=...)` accepts URL-schemed `.zarr`/`.ome.zarr` strings
  on both backends (Canvas2D routes them through bioio).
- HCS plates on the viv backend: FOV switching swaps the zarr subpath browser-side.
- Viv backend: kernel chunk bridge renders local / `s3://` / `gs://` OME-Zarr stores and `zarr.Group` inputs of any size (zarr v2 + v3, NGFF v0.4/v0.5); chunk-aware tile cache (`bridge_cache_bytes`).
- New `anybioimage.ngff` module: lenient OME-NGFF metadata reader used by every zarr path (replaces the urllib-only probe).
- `set_image(..., storage_options=)` / `set_plate(..., storage_options=)` for fsspec credentials; new `remote` extra (s3fs, gcsfs).

### Changed
- `add_mask` raises `ValueError` for a label stack that does not fit the image's T/Z sizes;
  before, it silently showed the first frame on every plane.
- Canvas2D ESM extracted verbatim to `anybioimage/frontend/viewer/src/canvas2d-chrome.js`
  (served raw — behavior identical; no Node needed for the default backend).
- zarr support is an optional extra: `pip install "anybioimage[zarr]"` (`zarr>=3.1`,
  `bioio>=3.0`, `bioio-ome-zarr>=3.0`). The base install no longer pulls zarr, dask or xarray.
  Loading a zarr store without the extra raises an ImportError naming the install command.
  Browser-direct `http(s)` URLs on the viv backend need no extra.
- `requires-python` is now `>=3.11`.
- Dependency floors raised to tested versions: `numpy>=1.26`, `pandas>=1.5`, `pillow>=9.2`,
  `bioio>=3.0` in the `bioio` extra.
- An unreachable zarr host now raises `ConnectionError` naming the URL instead of a
  bioio "unsupported file format" traceback.
- Example notebooks point at the new IDR host (`livingobjects.ebi.ac.uk`).

### Fixed
- T/Z sliders now update the picture on images under 1 megapixel; before, the status text
  moved but the canvas stayed on the old plane.
- The layers panel's mask colour swatch and "Contours only" checkbox now change the overlay;
  before, they changed nothing on screen.
- After a T/Z step the canvas no longer shows the previous plane at full brightness while the
  new plane loads: the old picture is dimmed with a "Loading T 5/9" badge until it arrives.
- Zooming out to a lower resolution level no longer changes the image's coordinates:
  `width`/`height`, rectangles, polygons and points stay in full-resolution pixels, masks
  stay aligned (they were drawn 2x / 4x too large), SAM prompts are scaled, and the view no
  longer jumps when the level switches.
- The viewer switches resolution levels on its own copy of a `BioImage`; the caller's
  object keeps its level. Loading a new image resets the level.

### Performance
- Canvas2D: T/Z steps to planes already loaded in the browser take ~55 ms instead of ~450 ms
  (2048x2048 image). Tiles were drawn through a canvas filter even at default
  brightness/contrast, which costs ~8 ms per tile in Chrome.
- Canvas2D tiles: one tile request in flight at a time, visible plane before prefetch, and a
  faster base64 decode. Measured in marimo on a 2048x2048 OME-Zarr: first visit to a plane
  2.0 s median instead of 2.9 s (worst 2.3 s instead of 4.2 s), longest page freeze 0.66 s
  instead of 1.6 s. Tiles requested before a channel colour/contrast change are discarded,
  so no tile in the old colour can stay on screen.

### Documentation
- Agent skill in `skills/anybioimage/` (SKILL.md format) describing how to use the viewer
  correctly from coding agents; see the README section "Using anybioimage with AI coding agents".

### Build
- `anybioimage/frontend/viewer/` esbuild bundle for the viv backend; pre-built
  bundle committed and shipped in the wheel (no Node at install time).
- CI: bundle freshness + size gates (`.github/workflows/bundle.yml`).

## [0.3.1] - 2026-05-22

### Fixed
- Unified rendering pipeline to fix contrast and auto-contrast bugs
- SAM mask size mismatch: resize predicted mask to image dimensions before adding overlay

### Changed
- Updated documentation and README with improved examples and images

## [0.3.0]

### Changed
- Renamed package from `anyimage` to `anybioimage`
- Updated all imports: `from anyimage import ...` → `from anybioimage import ...`
- Updated repository URLs and documentation
- Updated GitHub workflows and CI configuration
- Replaced all `print()` calls with proper `logging` module usage
- Narrowed broad `except Exception` to specific exception types where appropriate
- Consolidated duplicate JS event listeners for `current_t`/`current_z`
- Deduplicated cursor map definition in JS frontend (defined once as `CURSORS` constant)

### Added
- Automated PyPI publishing via GitHub releases
- Release process documentation (RELEASING.md)
- Comprehensive docstring for `BioImageViewer` class
- Widget `close()` method for proper resource cleanup (cancels precompute, shuts down thread pool)
- JS error boundary in `render()` to display errors instead of silently failing
- `CONTRIBUTING.md` with development setup and architecture guide
- `ROADMAP.md` with planned features by milestone
- Additional mixin and integration tests
- Project URLs in pyproject.toml (Documentation, Changelog, Issues)
- Python 3.13 classifier
- This changelog

### Fixed
- Version mismatch: `__init__.py` now matches `pyproject.toml` (was "0.1.0", now "0.3.0")
- Old package name "anyimage" references in documentation

### Removed
- Unused `build_channel_lut()` function and `_lut_cache` globals from `utils.py`

## [0.2.0] - Previous Release

Initial release as `anyimage` with core functionality:
- Multi-dimensional image viewer (5D: TCZYX)
- Mask overlay support
- Annotation tools (rectangles, polygons, points)
- SAM (Segment Anything Model) integration
- HCS plate support for OME-Zarr
- Tile-based rendering with caching
