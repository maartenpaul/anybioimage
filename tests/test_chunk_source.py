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
