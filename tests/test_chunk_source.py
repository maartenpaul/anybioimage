"""Chunk sources: in-RAM arrays and lazy planes served through the bridge."""
import numpy as np
import pytest

from anybioimage.chunk_source import ArraySource, as_tczyx
from anybioimage.mixins import zarr_bridge as zb


def test_as_tczyx_rules():
    assert as_tczyx(np.zeros((8, 9))).shape == (1, 1, 1, 8, 9)
    assert as_tczyx(np.zeros((8, 9, 3))).shape == (1, 3, 1, 8, 9)      # HWC
    assert as_tczyx(np.zeros((5, 8, 9))).shape == (1, 5, 1, 8, 9)      # CYX
    assert as_tczyx(np.zeros((2, 3, 8, 9))).shape == (1, 2, 3, 8, 9)
    assert as_tczyx(np.zeros((4, 2, 3, 8, 9))).shape == (4, 2, 3, 8, 9)
    assert as_tczyx(np.zeros((1, 4, 2, 3, 8, 9))).shape == (4, 2, 3, 8, 9)
    with pytest.raises(ValueError):
        as_tczyx(np.zeros(3))


def test_as_tczyx_hwc_moves_channel_axis():
    a = np.zeros((8, 9, 3), np.uint8)
    a[..., 2] = 7
    assert (as_tczyx(a)[0, 2, 0] == 7).all()


def test_array_source_levels_are_views():
    a = np.arange(2 * 1 * 1 * 2048 * 1024, dtype=np.uint16).reshape(2, 1, 1, 2048, 1024)
    s = ArraySource(a)
    assert [lv.shape[3:] for lv in s.levels] == [(2048, 1024), (1024, 512), (512, 256)]
    assert s.levels[0].chunks == (1, 1, 1, 512, 512)
    assert s.levels[2].chunks == (1, 1, 1, 512, 256)
    assert np.shares_memory(s.levels[1][0, 0, 0], a)
    assert s.size("t") == 2 and s.size("x") == 1024 and s.dtype == np.uint16
    assert s.axes == ["t", "c", "z", "y", "x"] and s.omero_channels == [] and s.channel_names == []


def test_array_source_small_plane_single_level():
    s = ArraySource(np.zeros((1, 1, 1, 100, 80), np.uint8))
    assert len(s.levels) == 1 and s.levels[0].chunks == (1, 1, 1, 100, 80)


def test_array_source_rejects_non_5d():
    with pytest.raises(ValueError):
        ArraySource(np.zeros((4, 4)))


@pytest.mark.parametrize("a", [
    np.arange(600 * 700, dtype=">u2").reshape(1, 1, 1, 600, 700),
    np.arange(600 * 700, dtype=np.int16).reshape(1, 1, 1, 600, 700) - 1000,
    np.asfortranarray(np.arange(600 * 700, dtype=np.float64).reshape(1, 1, 1, 600, 700)),
], ids=["big-endian", "signed", "fortran-float64"])
def test_array_source_serves_through_read_tile_block(a):
    s = ArraySource(a)
    out = zb.viv_dtype(s.dtype)
    tiles = zb.read_tile_block(s, 0, 0, 0, 0, 1, 1, 512, out, 1 << 30)
    w, h, raw = tiles[(0, 0, 0, 0, 1, 1)]
    assert (w, h) == (188, 88)
    np.testing.assert_array_equal(
        np.frombuffer(raw, out).reshape(h, w), a[0, 0, 0, 512:, 512:].astype(out))


def test_sample_channel_ranges_percentile_window():
    from anybioimage.chunk_source import sample_channel_ranges
    a = np.full((3, 2, 1, 64, 64), 100, np.uint16)
    a[:, 1] = 500
    a[2, 0, 0, 0, 0] = 60000          # one hot pixel in the last timepoint
    r = sample_channel_ranges(ArraySource(a))
    assert r[0][0] == 100 and r[0][1] == 60000 and r[0][3] < 1000   # hot pixel does not set the window
    assert r[1][:2] == (500.0, 500.0)


def test_sample_channel_ranges_too_big_returns_empty_for_chunked_stores():
    from anybioimage.chunk_source import sample_channel_ranges

    class Store:                      # like a zarr store: a strided read still decodes every chunk
        axes = ["t", "c", "z", "y", "x"]
        levels = [np.zeros((1, 1, 1, 64, 64), np.uint8)]

    assert sample_channel_ranges(Store(), max_pixels=10) == []
    # An in-RAM array is read every n-th pixel instead.
    assert len(sample_channel_ranges(ArraySource(np.zeros((1, 1, 1, 64, 64), np.uint8)), max_pixels=10)) == 1


def test_sample_channel_ranges_ignores_nan():
    from anybioimage.chunk_source import sample_channel_ranges
    a = np.ones((1, 1, 1, 32, 32), np.float32)
    a[0, 0, 0, 0, 0] = np.nan
    a[0, 0, 0, 1, 1] = 3.0
    lo, hi, _, _ = sample_channel_ranges(ArraySource(a))[0]
    assert (lo, hi) == (1.0, 3.0)


class CountingLevel:
    """5D array-like that counts reads."""

    def __init__(self, a):
        self.a, self.reads = a, 0
        self.shape, self.dtype = a.shape, a.dtype

    def __getitem__(self, idx):
        self.reads += 1
        return self.a[idx]


def test_lazy_plane_source_reads_plane_once():
    from anybioimage.chunk_source import LazyPlaneSource
    data = np.arange(2 * 1 * 1 * 1024 * 1024, dtype=np.uint16).reshape(2, 1, 1, 1024, 1024)
    lv = CountingLevel(data)
    s = LazyPlaneSource([lv], lv.dtype)
    out = zb.viv_dtype(s.dtype)
    for tx, ty in ((0, 0), (1, 0), (0, 1), (1, 1)):
        tiles = zb.read_tile_block(s, 0, 1, 0, 0, tx, ty, 512, out, 1 << 30)
    assert lv.reads == 1
    w, h, raw = tiles[(0, 1, 0, 0, 1, 1)]
    np.testing.assert_array_equal(np.frombuffer(raw, out).reshape(h, w), data[1, 0, 0, 512:, 512:])


def test_lazy_plane_source_cache_is_bounded():
    from anybioimage.chunk_source import LazyPlaneSource
    lv = CountingLevel(np.zeros((8, 1, 1, 512, 512), np.uint16))
    s = LazyPlaneSource([lv], lv.dtype, cache_bytes=3 * 512 * 512 * 2)
    for t in range(8):
        zb.read_tile_block(s, 0, t, 0, 0, 0, 0, 512, np.dtype("uint16"), 1 << 30)
    zb.read_tile_block(s, 0, 0, 0, 0, 0, 0, 512, np.dtype("uint16"), 1 << 30)
    assert lv.reads == 9            # plane 0 was evicted and read again


def test_lazy_plane_source_levels_and_ranges():
    from anybioimage.chunk_source import LazyPlaneSource, sample_channel_ranges
    a = np.full((2, 2, 3, 1024, 1024), 7, np.uint16)
    s = LazyPlaneSource([CountingLevel(a), CountingLevel(a[..., ::2, ::2])], a.dtype, channel_names=["a", "b"])
    assert [lv.shape for lv in s.levels] == [(2, 2, 3, 1024, 1024), (2, 2, 3, 512, 512)]
    assert s.levels[1].chunks == (1, 1, 1, 512, 512) and s.channel_names == ["a", "b"]
    assert sample_channel_ranges(s) == [(7.0, 7.0, 7.0, 7.0)] * 2
