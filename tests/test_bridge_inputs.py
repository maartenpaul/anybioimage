"""Non-zarr inputs on the viv backend go through the kernel chunk bridge."""
import sys

import numpy as np
import pytest

from anybioimage import BioImageViewer


@pytest.fixture
def viv(monkeypatch):
    import anybioimage.viewer as viewer_mod
    monkeypatch.setattr(viewer_mod, "get_backend_esm", lambda name: "export default {}")
    v = BioImageViewer(render_backend="viv")
    v._sent = []
    v.send = lambda content, buffers=None: v._sent.append((content, buffers or []))
    yield v
    v.close()


def test_numpy_on_viv_uses_bridge(viv):
    a = np.zeros((3, 2, 4, 1024, 600), np.uint16)
    viv.set_image(a)
    zs = viv._zarr_source
    assert zs["mode"] == "bridge" and zs["dtype"] == "uint16" and len(zs["levels"]) == 2
    assert zs["labels"] == ["t", "c", "z", "y", "x"]
    assert (viv.dim_t, viv.dim_c, viv.dim_z, viv.height, viv.width) == (3, 2, 4, 1024, 600)
    assert viv._full_array is None and viv.image_data == ""
    assert np.shares_memory(viv._bridge_image.levels[0][0, 0, 0], a)      # no copy


def test_numpy_2d_and_rgb_on_viv(viv):
    viv.set_image(np.zeros((64, 80), np.uint8))
    assert (viv.dim_c, viv.height, viv.width) == (1, 64, 80)
    viv.set_image(np.zeros((64, 80, 3), np.uint8))
    assert (viv.dim_c, viv.height, viv.width) == (3, 64, 80)
    assert viv._zarr_source["levels"][0]["shape"] == [1, 3, 1, 64, 80]


def test_numpy_on_viv_without_zarr_installed(viv, monkeypatch):
    monkeypatch.setitem(sys.modules, "zarr", None)      # import zarr -> ImportError
    viv.set_image(np.zeros((64, 64), np.uint8))
    assert viv._zarr_source["mode"] == "bridge"


def test_numpy_on_canvas2d_unchanged():
    v = BioImageViewer()
    v.set_image(np.zeros((64, 64), np.uint8))
    assert not v._zarr_source and v.image_data


def test_second_image_replaces_first_on_bridge(viv):
    viv.set_image(np.zeros((1, 1, 1, 600, 600), np.uint16))
    gen = viv._bridge_gen
    viv.set_image(np.ones((1, 1, 1, 700, 700), np.uint16))
    assert viv._bridge_gen > gen and viv.width == 700


def test_non_array_garbage_still_raises(viv):
    with pytest.raises(ValueError):
        viv.set_image(np.float32(3.0))
