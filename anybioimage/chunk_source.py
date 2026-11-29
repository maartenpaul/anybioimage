"""Chunk sources: what the kernel chunk bridge can serve besides OME-Zarr.

The bridge (``mixins/zarr_bridge.py``) reads a small duck type from its image:
``axes``, ``dtype``, ``omero_channels``, ``size(axis)`` and ``levels``, where
each level has ``shape``, ``chunks``, ``dtype`` and slicing. ``ngff.NgffImage``
provides it for zarr stores; the classes here provide it for in-RAM arrays.
"""
from __future__ import annotations

import numpy as np

TILE = 512
_AXES = ["t", "c", "z", "y", "x"]


def as_tczyx(data) -> np.ndarray:
    """View ``data`` as a 5D TCZYX array without copying where possible.

    2D → (1,1,1,Y,X); 3D with last dim ≤ 4 → HWC moved to (1,C,1,Y,X); other
    3D → CYX; 4D → CZYX; 5D → TCZYX; more than 5D → leading axes dropped.
    """
    data = np.asarray(data)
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
