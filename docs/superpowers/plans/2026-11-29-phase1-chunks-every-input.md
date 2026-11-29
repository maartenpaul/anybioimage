# Phase 1: Chunks For Every Input — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On `render_backend="viv"`, numpy arrays and bioio images are served through the kernel chunk bridge like OME-Zarr, and stepping T/Z in marimo meets the spec's speed targets.

**Architecture:** A `ChunkSource` duck type (what the bridge already reads from `NgffImage`) gets two new implementations: `ArraySource` over an in-RAM TCZYX array with strided pyramid levels, and `LazyPlaneSource` over dask levels with a plane LRU. The bridge gains a batched request message with a step sequence number and a priority queue so stale steps are dropped and prefetch never delays visible tiles. The browser pixel sources share one client that batches requests, tracks the step, and prefetches neighbour planes.

**Tech Stack:** Python 3.11+, numpy, traitlets/anywidget, pytest; JS: @hms-dbmi/viv 0.17.3, deck.gl 9.0.38, React 18, esbuild, vitest.

**Spec:** `docs/superpowers/specs/2026-11-29-one-gpu-viewer-design.md`

**Execution:** native (Claude, this session); Maarten delegated plan decisions on 2026-11-29. Worktree `.worktrees/chunks`, branch `feature/chunks-every-input` from `origin/main`. Local commits only; pushing and the PR need Maarten's go.

## Global Constraints

- canvas2d stays the default backend and its behaviour does not change in this phase.
- No public API change: `set_image` signature and all public traitlets keep their shapes.
- zarr stays optional: numpy on viv must work with `zarr` not installed.
- Replies to the browser are sent only from bridge worker threads (`make_bridge_thread`).
- `set_image` on the new path never copies or scans the full array.
- Tile size and array-source chunks: 512.
- The committed bundle `anybioimage/frontend/viewer/dist/viewer-bundle.js` is rebuilt whenever frontend source changes; size cap 4 MB.
- Speed targets (marimo, numpy 6T x 2C x 4Z x 2048x2048 uint16, fit-to-screen): stepping first pass median <= 400 ms and max <= 1000 ms; jump to a never-fetched plane median <= 600 ms; revisit median <= 150 ms; frame gap <= 150 ms; rapid scrub lands on the right plane.

## Review Focus

1. Signed-integer or float64 array: displays with sane contrast (served as float32), no wrap-around.
2. Array with a plane smaller than one tile (e.g. 100x80): one partial tile, one level, renders.
3. Non-contiguous or big-endian numpy input: served with correct bytes (no garbage image).
4. Rapid scrub: stale steps dropped in the kernel, yet the final plane always arrives (never a permanently missing tile).
5. Loading a second image while requests for the first are queued: no tile of the old image is shown.

---

## File structure

- Create `anybioimage/chunk_source.py`: `ArraySource`, `LazyPlaneSource`, `as_tczyx`, `sample_channel_ranges`.
- Modify `anybioimage/mixins/zarr_bridge.py`: batched `chunks` message, step sequence, priority queue, stale replies, range sampling hook.
- Modify `anybioimage/mixins/image_loading.py`: route numpy and BioImage to the bridge on viv; `_set_numpy_image` uses `as_tczyx`.
- Create `anybioimage/frontend/viewer/src/render/pixel-sources/bridge-client.js`: shared request batching, step tracking, prefetch.
- Modify `.../pixel-sources/anywidget-source.js`, `bridge-source.js`: use the client.
- Modify `.../render/layers/buildImageLayer.js`: memoised selections; `.../render/VivCanvas.jsx`: bridge-mode layer props.
- Create `tools/perf/` (`lib.js`, `perf.js`, `nb_numpy_viv.py`, `README.md`): the browser harness.
- Tests: `tests/test_chunk_source.py`, additions to `tests/test_zarr_bridge.py`, `tests/test_render_backend.py`; `bridge-client.test.js`, additions to `buildImageLayer.test.js`.

---

### Task 1: `ArraySource` and `as_tczyx`

**Files:** Create `anybioimage/chunk_source.py`; Test `tests/test_chunk_source.py`; Modify `anybioimage/mixins/image_loading.py` (`_set_numpy_image` shape block only).

**Interfaces:**
- Produces: `as_tczyx(data) -> np.ndarray` (5D view; same rules as today's `_set_numpy_image`: 2D -> (1,1,1,Y,X); 3D with last dim <= 4 -> HWC moved to (1,C,1,Y,X); 3D otherwise CYX; 4D -> (1,C,Z,Y,X); 5D as is; >5D drop leading axes by `[0]`; <2D raises the existing `ValueError` text).
- Produces: `ArraySource(arr5d)` with `axes == ["t","c","z","y","x"]`, `dtype` (native byte order), `omero_channels == []`, `channel_names: list[str] == []`, `size(axis) -> int`, `shape`, `levels: list` where each level has `.shape`, `.chunks == (1,1,1,min(512,Y),min(512,X))`, `.dtype`, `__getitem__`. Level n is `arr[..., ::2**n, ::2**n]`; levels are added while `max(Y, X) / 2**n >= 512`; level 0 always exists.

- [ ] **Step 1: tests**

```python
def test_as_tczyx_rules():
    assert as_tczyx(np.zeros((8, 9))).shape == (1, 1, 1, 8, 9)
    assert as_tczyx(np.zeros((8, 9, 3))).shape == (1, 3, 1, 8, 9)      # HWC
    assert as_tczyx(np.zeros((5, 8, 9))).shape == (1, 5, 1, 8, 9)      # CYX
    assert as_tczyx(np.zeros((2, 3, 8, 9))).shape == (1, 2, 3, 8, 9)
    assert as_tczyx(np.zeros((4, 2, 3, 8, 9))).shape == (4, 2, 3, 8, 9)
    assert as_tczyx(np.zeros((1, 4, 2, 3, 8, 9))).shape == (4, 2, 3, 8, 9)
    with pytest.raises(ValueError): as_tczyx(np.zeros(3))

def test_array_source_levels_are_views():
    a = np.arange(2*1*1*2048*1024, dtype=np.uint16).reshape(2, 1, 1, 2048, 1024)
    s = ArraySource(a)
    assert [lv.shape[3:] for lv in s.levels] == [(2048, 1024), (1024, 512), (512, 256)]
    assert s.levels[0].chunks == (1, 1, 1, 512, 512)
    assert s.levels[2].chunks == (1, 1, 1, 512, 256)
    assert np.shares_memory(s.levels[1][0, 0, 0], a)
    assert s.size("t") == 2 and s.size("x") == 1024 and s.dtype == np.uint16

def test_array_source_small_plane_single_level():
    s = ArraySource(np.zeros((1, 1, 1, 100, 80), np.uint8))
    assert len(s.levels) == 1 and s.levels[0].chunks == (1, 1, 1, 100, 80)

def test_array_source_serves_through_read_tile_block():   # Review Focus 1-3
    for a in (np.arange(600*700, dtype=">u2").reshape(1, 1, 1, 600, 700),
              np.arange(600*700, dtype=np.int16).reshape(1, 1, 1, 600, 700) - 1000,
              np.asfortranarray(np.arange(600*700, dtype=np.float64).reshape(1, 1, 1, 600, 700))):
        s = ArraySource(a); out = zb.viv_dtype(s.dtype)
        tiles = zb.read_tile_block(s, 0, 0, 0, 0, 1, 1, 512, out, 1 << 30)
        w, h, raw = tiles[(0, 0, 0, 0, 1, 1)]
        assert (w, h) == (188, 88)
        np.testing.assert_array_equal(np.frombuffer(raw, out).reshape(h, w), a[0, 0, 0, 512:, 512:].astype(out))
```

- [ ] **Step 2:** run `pytest tests/test_chunk_source.py -q`, expect import failure.
- [ ] **Step 3:** implement in `anybioimage/chunk_source.py`; make `_set_numpy_image` call `as_tczyx` for its shape block (keep its `ascontiguousarray` step).
- [ ] **Step 4:** run `pytest tests/ -q`, expect all pass (existing 300-odd tests unchanged).
- [ ] **Step 5:** commit `feat: ArraySource chunk source for in-RAM arrays`.

### Task 2: channel ranges from a sample

**Files:** Modify `anybioimage/chunk_source.py`, `anybioimage/mixins/zarr_bridge.py` (`_attach_bridge`, replace `_default_channel_ranges`); Test `tests/test_chunk_source.py`, `tests/test_zarr_bridge.py`.

**Interfaces:**
- Produces: `sample_channel_ranges(src, max_pixels=4*1024*1024) -> list[tuple[float, float, float, float]]`, one `(abs_min, abs_max, lo, hi)` per channel, from the lowest level, planes at t in {0, T//2, T-1} (deduplicated) and z = Z//2. `abs_*` is min/max of the sample, `lo`/`hi` its 0.5 / 99.5 percentiles. Returns `[]` when the lowest-level plane exceeds `max_pixels`. Works for any axes order the bridge supports (absent t/c/z axes count as size 1).
- `_attach_bridge`: when the source has no `omero_channels`, set per channel `data_min, data_max = abs_min, abs_max` and `min, max = (lo-abs_min)/span, (hi-abs_min)/span` when `abs_max > abs_min`. Channel names come from `getattr(img, "channel_names", [])` when present.

- [ ] **Step 1: tests**

```python
def test_sample_channel_ranges_percentile_window():
    a = np.full((3, 2, 1, 64, 64), 100, np.uint16)
    a[:, 1] = 500; a[2, 0, 0, 0, 0] = 60000          # one hot pixel in the last timepoint
    r = sample_channel_ranges(ArraySource(a))
    assert r[0][0] == 100 and r[0][1] == 60000 and r[0][3] < 1000   # hot pixel does not set the window
    assert r[1][:2] == (500.0, 500.0)

def test_sample_channel_ranges_too_big_returns_empty():
    assert sample_channel_ranges(ArraySource(np.zeros((1, 1, 1, 64, 64), np.uint8)), max_pixels=10) == []

def test_attach_bridge_array_sets_window(viv):
    a = np.full((1, 1, 1, 64, 64), 100, np.uint16); a[0, 0, 0, :8] = 1100; a[0, 0, 0, 0, 0] = 60000
    viv._attach_bridge(ArraySource(a))
    ch = viv._channel_settings[0]
    assert ch["data_min"] == 100 and ch["data_max"] == 60000 and 0 < ch["max"] < 0.1
```

Keep `test_attach_bridge_without_omero_samples_lowest_level` passing (adjust its expected window only if it asserted `min == 0.0, max == 1.0`; then assert `data_min`/`data_max` instead).

- [ ] **Step 2:** run, expect fail. **Step 3:** implement. **Step 4:** `pytest tests/ -q` pass. **Step 5:** commit `feat: percentile display window from a sampled plane on the bridge`.

### Task 3: numpy on viv goes through the bridge

**Files:** Modify `anybioimage/mixins/image_loading.py` (`set_image` dispatch); Test `tests/test_render_backend.py`.

**Interfaces:**
- Consumes: `as_tczyx`, `ArraySource`, `self._attach_bridge(src)`.
- Produces: `BioImageViewer(render_backend="viv").set_image(ndarray)` results in `_zarr_source["mode"] == "bridge"`; the old "Non-zarr input on viv backend" log line is gone for numpy.

- [ ] **Step 1: tests** (reuse the `viv` fixture pattern of `tests/test_zarr_bridge.py`)

```python
def test_numpy_on_viv_uses_bridge(viv):
    a = np.zeros((3, 2, 4, 1024, 600), np.uint16)
    viv.set_image(a)
    zs = viv._zarr_source
    assert zs["mode"] == "bridge" and zs["dtype"] == "uint16" and len(zs["levels"]) == 2
    assert (viv.dim_t, viv.dim_c, viv.dim_z, viv.height, viv.width) == (3, 2, 4, 1024, 600)
    assert viv._full_array is None and viv.image_data == ""

def test_numpy_on_viv_without_zarr_installed(viv, monkeypatch):
    monkeypatch.setitem(sys.modules, "zarr", None)      # import zarr -> ImportError
    viv.set_image(np.zeros((64, 64), np.uint8))
    assert viv._zarr_source["mode"] == "bridge"

def test_numpy_on_canvas2d_unchanged():
    v = BioImageViewer(); v.set_image(np.zeros((64, 64), np.uint8))
    assert not v._zarr_source and v.image_data

def test_second_image_replaces_first_on_bridge(viv):   # Review Focus 5
    viv.set_image(np.zeros((1, 1, 1, 600, 600), np.uint16)); g = viv._bridge_gen
    viv.set_image(np.ones((1, 1, 1, 700, 700), np.uint16))
    assert viv._bridge_gen > g and viv.width == 700
```

- [ ] **Step 2:** fail. **Step 3:** implement. **Step 4:** `pytest tests/ -q`. **Step 5:** commit `feat: numpy arrays render through the chunk bridge on the viv backend`.

### Task 4: bioio images on viv

**Files:** Modify `anybioimage/chunk_source.py` (`LazyPlaneSource`), `anybioimage/mixins/image_loading.py`; Test `tests/test_chunk_source.py`, `tests/test_render_backend.py`.

**Interfaces:**
- Produces: `LazyPlaneSource(levels: list, dtype, channel_names: list[str] = (), cache_bytes: int = 256 * 1024**2)` where each element of `levels` is a 5D TCZYX array-like supporting `arr[t, c, z]` returning something `np.asarray` accepts (dask arrays qualify). Same attributes as `ArraySource`. Each level reports chunks `(1,1,1,min(512,Y),min(512,X))`; a read of any region of plane (t,c,z) materialises that whole plane once and keeps it in a byte-bounded, thread-safe LRU shared by all levels.
- `set_image(BioImage)` on viv: private copy via the existing `_private_bioimage`; if total bytes <= `_EAGER_LOAD_BYTES`, compute TCZYX once and attach `ArraySource` (with `channel_names`); else attach `LazyPlaneSource` with one dask level per native resolution level (`set_resolution_level(i)` then `get_image_dask_data("TCZYX")`, on the private copy), or a single level when there are none. `scenes` / `current_scene` traitlets are filled as `_set_bioimage` does; changing `current_scene` on viv re-attaches for the new scene.

- [ ] **Step 1: tests**

```python
class CountingLevel:           # 5D, counts plane reads
    def __init__(self, a): self.a, self.reads = a, 0; self.shape, self.dtype = a.shape, a.dtype
    def __getitem__(self, idx): self.reads += 1; return self.a[idx]

def test_lazy_plane_source_reads_plane_once():
    lv = CountingLevel(np.arange(2*1*1*1024*1024, dtype=np.uint16).reshape(2, 1, 1, 1024, 1024))
    s = LazyPlaneSource([lv], lv.dtype)
    out = zb.viv_dtype(s.dtype)
    for tx, ty in ((0, 0), (1, 0), (0, 1), (1, 1)):
        zb.read_tile_block(s, 0, 1, 0, 0, tx, ty, 512, out, 1 << 30)
    assert lv.reads == 1

def test_lazy_plane_source_cache_is_bounded():
    lv = CountingLevel(np.zeros((8, 1, 1, 512, 512), np.uint16))
    s = LazyPlaneSource([lv], lv.dtype, cache_bytes=3 * 512 * 512 * 2)
    for t in range(8): zb.read_tile_block(s, 0, t, 0, 0, 0, 0, 512, np.dtype("uint16"), 1 << 30)
    zb.read_tile_block(s, 0, 0, 0, 0, 0, 0, 512, np.dtype("uint16"), 1 << 30)
    assert lv.reads == 9            # plane 0 was evicted and read again
```

Plus one viewer test with a fake BioImage object (attributes `dims` with T/C/Z/Y/X, `dtype`, `dask_data`, `get_image_dask_data`, `channel_names`, `scenes`, `current_scene`, `resolution_levels`) asserting bridge mode, dims and channel names; and, when `bioio` and `bioio-tifffile` import, a real load of `examples/image.tif` (skip otherwise).

- [ ] **Step 2:** fail. **Step 3:** implement. **Step 4:** `pytest tests/ -q`. **Step 5:** commit `feat: bioio images render through the chunk bridge on the viv backend`.

### Task 5: batched requests, step sequence, stale drop

**Files:** Modify `anybioimage/mixins/zarr_bridge.py`; Test `tests/test_zarr_bridge.py`.

**Interfaces:**
- New message JS -> Py: `{"kind": "chunks", "seq": int, "priority": 0 | 1, "tiles": [{"requestId", "level", "t", "c", "z", "tx", "ty", "tileSize"}, ...]}`. `priority` 0 = visible, 1 = prefetch.
- Replies are unchanged per tile, plus a stale reply `{"kind": "chunk", "requestId": id, "ok": false, "stale": true}` (no buffer).
- The old single `{"kind": "chunk", ...}` message keeps working and is treated as `seq = latest, priority = 0`.
- `_BridgeWorkers.submit(fn, order: tuple = ())`: jobs run lowest `order` first (FIFO within equal order). The bridge passes `order = (-seq, priority)`.
- Kernel tracks `self._bridge_seq` = highest seq seen (reset to 0 in `_swap_bridge_image`). A job whose seq < `self._bridge_seq` when a worker picks it up is answered stale without reading. A job already reading is not interrupted.
- Cache hits are answered immediately in arrival order regardless of seq (they cost nothing and fill the browser cache).

- [ ] **Step 1: tests**

```python
def test_batched_chunks_all_answered(viv, v04_store): ...
    # one "chunks" message with 4 tiles -> 4 ok replies with matching requestIds

def test_stale_step_is_dropped_but_latest_served(viv):      # Review Focus 4
    # BlockingFakeArray source; 4 workers parked on step 1 reads; queue 4 more step-1 tiles,
    # then send step 2 with 2 tiles; release the gate.
    # Expect: the 4 queued step-1 tiles reply {"ok": False, "stale": True};
    #         both step-2 tiles reply ok; no request is left unanswered.

def test_prefetch_runs_after_visible_of_same_step(viv):
    # one worker (monkeypatch BRIDGE_WORKERS=1), parked; queue priority-1 then priority-0 tiles of the
    # same seq; release; reply order has the priority-0 requestId first.

def test_workers_order_and_fifo_within_order():
    # _BridgeWorkers with one fake thread: submit a(order=(0,)), b(order=(-1,)), c(order=(-1,)) while
    # parked -> run order b, c, a.

def test_swap_resets_seq(viv): ...
    # after set_image of a new array, a "chunks" message with seq=1 is served, not stale.
```

- [ ] **Step 2:** fail. **Step 3:** implement (`queue.PriorityQueue` with a monotonic tie-breaker; shutdown sentinels sort last). **Step 4:** `pytest tests/ -q`. **Step 5:** commit `feat: batched chunk requests with stale-step drop and prefetch priority`.

### Task 6: browser client — batching, step tracking, prefetch

**Files:** Create `src/render/pixel-sources/bridge-client.js`, `bridge-client.test.js`; Modify `anywidget-source.js`, `bridge-source.js`, `buildImageLayer.js`, `buildImageLayer.test.js`, `VivCanvas.jsx`; rebuild `dist/viewer-bundle.js`.

**Interfaces:**
- `new BridgeClient(model, { dimT, dimZ })`: owns the `msg:custom` listener, the request id counter, pending promises and one flush timer for all levels.
  - `request(tile, { priority = 0, signal }) -> Promise<{ data, width, height } | throws AbortError>` where `tile = { level, t, c, z, tx, ty, tileSize, Ctor }`.
  - Step tracking: a priority-0 request whose `(t, z)` differs from the client's current step selection increments `seq` and records which axis moved. All requests flushed together go in one `{"kind":"chunks","seq","priority","tiles"}` message per priority.
  - A stale reply rejects that request with `AbortError` and does not cache.
  - Prefetch: when the last priority-0 request of the current step settles, the client asks, for every `(level, c, tx, ty)` it served in this step, the same tile at +1 and -1 on the axis last moved (clamped to `[0, dim)`, skipping tiles already cached), as one priority-1 batch. The first step of an image (no axis moved yet) prefetches `t+1` when `dimT > 1`, else `z+1`.
  - `destroy()` removes the listener, clears timers, rejects everything pending with `AbortError`.
- `AnywidgetPixelSource` keeps its per-level LRU and in-flight dedupe; it takes `client` in its options and calls `client.request`. `getRaster` is removed (nothing calls it once the background layer is off).
- `openBridge(model, zarrSource, { dimT, dimZ })` builds one client and returns `{ sources, destroy }`.
- `buildImageLayerProps`: returns the same `selections` array object when visible channel indices, `currentT`, `currentZ` and axis labels are unchanged since the previous call for the same `sources`.
- `VivCanvas`: in bridge mode the image layer also gets `maxRequests: 0` (deck's tile scheduler unthrottled, so all visible tiles go out in one batch) and `excludeBackground: true`. URL mode keeps Viv's defaults.

- [ ] **Step 1: vitest** (`bridge-client.test.js`, fake model with `on/off/send` and a manual `reply(id, ok, extra)`; fake timers):
  - 8 requests in one tick -> exactly one `send` with `kind: "chunks"`, 8 tiles, `seq: 1`, `priority: 0`.
  - changing `t` -> next batch has `seq: 2`; changing only `tx` -> same seq.
  - after all step replies arrive -> one more `send` with `priority: 1`, tiles at `t+1` and `t-1`, none outside `[0, dimT)`.
  - a prefetched tile requested later resolves without a `send`.
  - stale reply -> promise rejects with `name === 'AbortError'`, and a later request for the same tile sends again.
  - `destroy()` -> pending promises reject, no further `send`.
  - `buildImageLayer.test.js`: two calls differing only in `channels[0].max` return the identical `selections` object; changing `currentT` returns a new one.
- [ ] **Step 2:** `npx vitest run`, expect new tests failing.
- [ ] **Step 3:** implement; update existing `anywidget-source.test.js` / `bridge-source.test.js` to the client-based constructor.
- [ ] **Step 4:** `npx vitest run` all pass; `npm run build`; `npm run size`.
- [ ] **Step 5:** commit source and bundle: `feat: batched, step-aware chunk client with neighbour prefetch`.

### Task 7: measure, gate, document

**Files:** Create `tools/perf/lib.js`, `tools/perf/perf.js`, `tools/perf/nb_numpy_viv.py`, `tools/perf/README.md`; Modify `CHANGELOG.md`, `CLAUDE.md` (Viv backend paragraph: numpy/bioio now bridged), this plan (Results).

- [ ] **Step 1:** copy `lib.js` and `perf.js` from `docs/superpowers/plans/2026-11-20-browser-smoke/` (main checkout); add a `jump` pass to `perf.js` (after the cold passes: set T from 0 to a value at least 3 away that no pass has visited, record `last`); make the notebook take T, C, Z, size and backend from environment variables; README gives the three commands (start marimo, open browser, run-code).
- [ ] **Step 2:** run in marimo on the reference array; record stepping / jump / revisit / frame gap / scrub in **Results** below. Also record the kernel-side request log for one step (count of waves).
- [ ] **Step 3:** run the same in JupyterLab once, and once each in marimo for: uint8, float32, a 4096x4096 array, `examples/image.tif` via bioio, and `examples/image.zarr` (regression check of the existing bridge path).
- [ ] **Step 4: gate.** Targets met in marimo -> phase 1 done. Not met -> trace one round trip (kernel send time, websocket frame arrival, listener time) and try, in this order, measuring after each: (a) one reply message carrying all buffers of a batch; (b) zstd/lz4-free shrink by serving uint16 data as-is but tiles of 256; (c) stop and write up for the approach-B decision.
- [ ] **Step 5:** `pytest tests/ -q`, `npx vitest run`, `ruff check anybioimage/`; update CHANGELOG and CLAUDE.md; commit `docs: phase 1 results and perf harness`.

## Results

Measured 2026-11-29, headless Chromium, marimo 0.23.8 (`marimo run`), one run per row,
`tools/perf/run.sh`. All values in ms. "Step" is the first pass, one plane at a time.

| Case | Step median / max | Revisit median | Jump median / max | Frame gap max | Scrub lands right |
|---|---|---|---|---|---|
| Spike 2026-11-28 (before this plan), uint16 2048 | 850 / 1733 | 126 | not measured | 117 | yes |
| After batching + stale drop + prefetch, uint16 2048 | 348 / 866 | 80 | 904 / 1235 | 48 | yes |
| **Final (plus tile compression), uint16 2048** | **104 / 598** | **88** | **650 / 760** | **54** | **yes** |
| Final, uint8 2048 | 88 / 435 | 78 | 466 / 468 | 57 | yes |
| Final, float32 2048 | 80 / 852 | 108 | 882 / 889 | 68 | yes |
| Final, uint16 6T x 1C x 4Z x 4096 | 77 / 373 | 79 | 524 / 566 | 58 | yes |
| Final, `examples/image.zarr` (10T x 3Z x 2048, existing bridge path) | 95 / 466 | 72 | n/a (Z < 4) | 60 | yes |
| canvas2d on the reference array, same branch | 212 / 7636, 2 stuck planes | 46 | (thumbnail only) | 1194 | yes |
| JupyterLab 4.6.6, final, uint16 2048 (older driver, T and Z passes only) | 121 / 577 | 117 | not measured | 75 | not measured |

After the branch review fixes (same day, one more run of the reference case): step 151 / 535,
revisit 78, jump 518 / 564, frame gap 56, scrub lands right. The jump now meets its target on
uint16; the gain comes from each pyramid level no longer inflating tiles that belong to another
level. Step medians of 104 and 151 are two single runs of the same case, so read them as
"100 to 150". float32 was not re-measured.

No browser console errors in any run. `examples/image.tif` (one plane, 1040 x 1408 uint8) is
covered by a unit test that serves a tile through the bridge; with one plane there is nothing
to step.

Against the targets: stepping (<= 400 median, <= 1000 max), revisit (<= 150), frame gap (<= 150)
and scrub are met in every case. **Jump (<= 600 median): met for uint8, for 4096 px and, after
the review fixes, for uint16 2048 (518); float32 2048 measured 882 before those fixes and was
not re-measured.**

Where the jump time goes (traced once, uint16 2048, before compression): the request reaches
the kernel 105 ms after the slider moves, the kernel answers all 8 tiles within 15 ms, and
marimo's server then delivers them one at a time at about 90 ms per 0.5 MB tile. The cost is
per byte through marimo, so compression helped in proportion to how well the data shrinks; the
benchmark arrays are random noise in the low byte, close to the worst case (uint16 to 58%).

Decision at the gate: approach B (HTTP side channel) is not reopened. Stepping, which is what
browsing is, is 4x under target and has no freezes; the jump miss is 50 ms on worst-case data
for uint16 and real only for float32. The remaining jump cost is the 105 ms request latency
plus marimo's per-byte cost; phase 2 can look at the request latency when it rewrites the
slider handling.

Not measured: real mouse drags, Firefox/Safari, a remote JupyterHub, bioio files with several
planes, lazy (over 2 GB) bioio files in the browser, more than one viewer on a page.

## Self-review notes

- Spec coverage: data-path table (Tasks 1, 3, 4), ranges (2), bridge changes (5, 6), targets and measuring (7). Url-mode kernel store, layout, overlays, deletion and the Viv bump belong to later phases.
- Not covered here on purpose: SAM / histogram / auto-contrast on the bridged path (phase 2); HCS plates already attach `NgffImage`.
