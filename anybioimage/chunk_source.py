"""Chunk sources: what the kernel chunk bridge can serve besides OME-Zarr.

The bridge (``mixins/zarr_bridge.py``) reads a small duck type from its image:
``axes``, ``dtype``, ``omero_channels``, ``size(axis)`` and ``levels``, where
each level has ``shape``, ``chunks``, ``dtype`` and slicing. ``ngff.NgffImage``
provides it for zarr stores; the classes here provide it for in-RAM arrays.
"""
from __future__ import annotations

import threading
from collections import OrderedDict

import numpy as np

TILE = 512
_AXES = ["t", "c", "z", "y", "x"]


def as_tczyx(data) -> np.ndarray:
    """View ``data`` as a 5D TCZYX array without copying where possible.

    2D → (1,1,1,Y,X); 3D with last dim ≤ 4 → HWC moved to (1,C,1,Y,X); other
    3D → CYX; 4D → CZYX; 5D → TCZYX; more than 5D → leading axes dropped.
    """
    data = np.asarray(data)
    if data.dtype == bool:
        data = data.view(np.uint8)          # same bytes, a dtype the GPU can take
    elif data.dtype.kind == "c":
        data = np.abs(data)                 # show the magnitude of complex data
    while data.ndim > 5:
        data = data[0]
    if data.ndim == 2:
        return data[np.newaxis, np.newaxis, np.newaxis]
    if data.ndim == 3:
        if data.shape[-1] <= 4:
            return np.moveaxis(data, -1, 0)[np.newaxis, :, np.newaxis]
        return data[np.newaxis, :, np.newaxis]
    if data.ndim == 4:
        return data[np.newaxis]
    if data.ndim == 5:
        return data
    raise ValueError(
        f"Cannot display {data.ndim}-dimensional data of dtype {data.dtype!r}; "
        "set_image() takes a 2-5D array, a BioImage, or an OME-Zarr path/URL"
    )


def _tile_chunks(shape) -> tuple[int, ...]:
    return (1, 1, 1, min(TILE, int(shape[3])), min(TILE, int(shape[4])))


def _n_levels(height: int, width: int) -> int:
    """Level 0 plus one halving for as long as the longer side stays ≥ TILE."""
    n = 1
    while max(height, width) / 2 ** n >= TILE:
        n += 1
    return n


class _ArrayLevel:
    """One pyramid level of an in-RAM array: a strided view, never a copy."""

    def __init__(self, arr: np.ndarray, step: int):
        self._a = arr[..., ::step, ::step] if step > 1 else arr
        self.shape = tuple(int(s) for s in self._a.shape)
        self.dtype = self._a.dtype
        self.chunks = _tile_chunks(self.shape)

    def __getitem__(self, idx):
        return self._a[idx]


class _SourceBase:
    axes = _AXES
    levels: list
    # Reading every n-th pixel costs no more than reading that many pixels
    # (unlike a zarr store, which decodes whole chunks).
    cheap_strides = True

    @property
    def shape(self) -> tuple[int, ...]:
        return tuple(int(s) for s in self.levels[0].shape)

    def size(self, axis: str) -> int:
        return self.shape[self.axes.index(axis)] if axis in self.axes else 1


class ArraySource(_SourceBase):
    """A 5D TCZYX numpy array served as tiles, with strided pyramid levels."""

    def __init__(self, arr: np.ndarray, channel_names=()):
        if arr.ndim != 5:
            raise ValueError(f"ArraySource needs a 5D TCZYX array, got {arr.ndim}D")
        self.dtype = arr.dtype.newbyteorder("=")
        self.omero_channels: list = []
        self.channel_names = [str(n) for n in channel_names]
        self.levels = [_ArrayLevel(arr, 2 ** n) for n in range(_n_levels(*arr.shape[3:]))]



class _PlaneCache:
    """Thread-safe LRU of whole YX planes, bounded by bytes.

    Concurrent requests for one plane (the four tiles of a plane usually land
    on four bridge workers at once) wait for a single read.
    """

    def __init__(self, max_bytes: int):
        self.max_bytes = int(max_bytes)
        self._d: OrderedDict[tuple, np.ndarray] = OrderedDict()
        self._nbytes = 0
        self._lock = threading.Lock()
        self._loading: dict[tuple, threading.Lock] = {}

    def get(self, key: tuple, load) -> np.ndarray:
        with self._lock:
            hit = self._d.get(key)
            if hit is not None:
                self._d.move_to_end(key)
                return hit
            key_lock = self._loading.setdefault(key, threading.Lock())
        with key_lock:
            with self._lock:
                hit = self._d.get(key)
                if hit is not None:
                    return hit
            try:
                plane = np.asarray(load())
                with self._lock:
                    self._d[key] = plane
                    self._nbytes += plane.nbytes
                    while self._nbytes > self.max_bytes and len(self._d) > 1:
                        _, old = self._d.popitem(last=False)
                        self._nbytes -= old.nbytes
            finally:
                with self._lock:
                    self._loading.pop(key, None)
        return plane


class _LazyLevel:
    """One level of a lazily read TCZYX array; reads go through the plane cache."""

    def __init__(self, arr, level: int, cache: _PlaneCache):
        self._a, self._level, self._cache = arr, level, cache
        self.shape = tuple(int(s) for s in arr.shape)
        self.dtype = np.dtype(arr.dtype)
        self.chunks = _tile_chunks(self.shape)

    def _plane(self, t: int, c: int, z: int) -> np.ndarray:
        return self._cache.get((self._level, t, c, z), lambda: self._a[t, c, z])

    def __getitem__(self, idx):
        idx = tuple(idx) + (slice(None),) * (5 - len(idx))
        spans = [range(*i.indices(n)) if isinstance(i, slice) else range(int(i), int(i) + 1)
                 for i, n in zip(idx[:3], self.shape[:3])]
        ys, xs = idx[3], idx[4]
        block = np.stack([
            np.stack([
                np.stack([self._plane(t, c, z)[ys, xs] for z in spans[2]])
                for c in spans[1]])
            for t in spans[0]])
        squeeze = tuple(ax for ax, i in enumerate(idx[:3]) if not isinstance(i, slice))
        return block.squeeze(axis=squeeze) if squeeze else block


class LazyPlaneSource(_SourceBase):
    """Lazily read TCZYX levels (e.g. dask arrays from bioio) served as tiles.

    Each element of ``levels`` is a 5D array-like where ``arr[t, c, z]`` gives
    one YX plane. Readers of flat files decode whole planes, so a plane is read
    once and kept in a byte-bounded LRU shared by all levels.
    """

    def __init__(self, levels, dtype, channel_names=(), cache_bytes: int = 256 * 1024 ** 2):
        self.dtype = np.dtype(dtype).newbyteorder("=")
        self.omero_channels: list = []
        self.channel_names = [str(n) for n in channel_names]
        cache = _PlaneCache(cache_bytes)
        self.levels = [_LazyLevel(arr, i, cache) for i, arr in enumerate(levels)]


_SAMPLE_MAX_PIXELS = 4 * 1024 * 1024
_PERCENTILE_MAX_VALUES = 1_000_000


def sample_channel_ranges(src, max_pixels: int = _SAMPLE_MAX_PIXELS) -> list[tuple[float, float, float, float]]:
    """Per-channel ``(abs_min, abs_max, lo, hi)`` from a small sample of ``src``.

    The sample is the lowest pyramid level at t = first, middle, last and
    z = middle. ``abs_*`` is its min/max; ``lo``/``hi`` are its 0.5 / 99.5
    percentiles, the opening display window. Sampling several timepoints keeps
    a timelapse that brightens or dims from opening clipped.

    A lowest level over ``max_pixels`` is read every n-th pixel when the source
    says that is cheap (``cheap_strides``); otherwise ``[]`` is returned and
    the caller keeps the dtype range.
    """
    arr = src.levels[-1]
    axes = list(src.axes)
    shape = tuple(int(s) for s in arr.shape)
    pixels = shape[axes.index("y")] * shape[axes.index("x")]
    stride = 1
    if pixels > max_pixels:
        if not getattr(src, "cheap_strides", False):
            return []
        stride = int(np.ceil(np.sqrt(pixels / max_pixels)))
    n_t = shape[axes.index("t")] if "t" in axes else 1
    n_c = shape[axes.index("c")] if "c" in axes else 1
    kept = [ax for ax in axes if ax in ("c", "y", "x")]
    planes = []
    for t in sorted({0, n_t // 2, n_t - 1}):
        idx = []
        for i, ax in enumerate(axes):
            if ax in ("y", "x"):
                idx.append(slice(None, None, stride))
            elif ax == "c":
                idx.append(slice(None))
            elif ax == "z":
                idx.append(shape[i] // 2)
            elif ax == "t":
                idx.append(t)
            else:
                idx.append(0)
        data = np.asarray(arr[tuple(idx)])
        data = np.moveaxis(data, kept.index("c"), 0) if "c" in kept else data[None]
        planes.append(data)
    out = []
    for c in range(n_c):
        vals = np.concatenate([p[c].ravel() for p in planes])
        if vals.dtype.kind == "f":
            vals = vals[np.isfinite(vals)]
        if vals.size == 0:
            out.append((0.0, 0.0, 0.0, 0.0))
            continue
        step = max(1, vals.size // _PERCENTILE_MAX_VALUES)
        lo, hi = np.percentile(vals[::step], (0.5, 99.5))
        out.append((float(vals.min()), float(vals.max()), float(lo), float(hi)))
    return out
