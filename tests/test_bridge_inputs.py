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


class _Dims:
    def __init__(self, shape):
        self.T, self.C, self.Z, self.Y, self.X = shape


class _Lazy:
    """dask-array stand-in: indexable, with compute()."""

    def __init__(self, a):
        self.a, self.shape, self.dtype, self.computed = a, a.shape, a.dtype, 0

    def compute(self):
        self.computed += 1
        return self.a

    def __getitem__(self, idx):
        return self.a[idx]


class FakeBioImage:
    def __init__(self, scenes, levels=1):
        self._scenes = scenes            # {name: 5D array}
        self.scenes = list(scenes)
        self.current_scene = self.scenes[0]
        self.resolution_levels = tuple(range(levels))
        self.current_resolution_level = 0
        self.channel_names = ["DAPI", "GFP"]
        self.lazies = []

    def _arr(self):
        step = 2 ** self.current_resolution_level
        return self._scenes[self.current_scene][..., ::step, ::step]

    dims = property(lambda self: _Dims(self._arr().shape))
    dtype = property(lambda self: self._arr().dtype)
    dask_data = property(lambda self: _Lazy(self._arr()))

    def get_image_dask_data(self, order):
        assert order == "TCZYX"
        self.lazies.append(_Lazy(self._arr()))
        return self.lazies[-1]

    def set_scene(self, name):
        self.current_scene = name

    def set_resolution_level(self, level):
        self.current_resolution_level = level


def test_bioimage_on_viv_small_is_loaded_once_and_bridged(viv):
    img = FakeBioImage({"s0": np.full((2, 2, 3, 600, 700), 5, np.uint16)})
    viv.set_image(img)
    assert viv._zarr_source["mode"] == "bridge"
    assert (viv.dim_t, viv.dim_c, viv.dim_z, viv.height, viv.width) == (2, 2, 3, 600, 700)
    assert [c["name"] for c in viv._channel_settings] == ["DAPI", "GFP"]
    assert sum(lz.computed for lz in img.lazies) == 1
    assert viv.scenes == ["s0"] and viv.current_scene == "s0"
    assert viv.image_data == "" and viv._bioimage is None


def test_bioimage_on_viv_large_stays_lazy_with_native_levels(viv, monkeypatch):
    from anybioimage.chunk_source import LazyPlaneSource
    from anybioimage.mixins import image_loading
    monkeypatch.setattr(image_loading, "_EAGER_LOAD_BYTES", 1000)
    img = FakeBioImage({"s0": np.zeros((1, 2, 1, 2048, 2048), np.uint8)}, levels=3)
    viv.set_image(img)
    assert isinstance(viv._bridge_image, LazyPlaneSource)
    assert [lv["shape"][3:] for lv in viv._zarr_source["levels"]] == [[2048, 2048], [1024, 1024], [512, 512]]
    assert all(lz.computed == 0 for lz in img.lazies)
    assert img.current_resolution_level == 0          # caller's object is left at level 0


def test_bioimage_scene_change_on_viv_reattaches(viv):
    img = FakeBioImage({"a": np.zeros((1, 2, 1, 64, 64), np.uint8), "b": np.zeros((3, 2, 1, 128, 96), np.uint8)})
    viv.set_image(img)
    gen = viv._bridge_gen
    viv.current_scene = "b"
    assert viv._bridge_gen > gen and (viv.dim_t, viv.height, viv.width) == (3, 128, 96)
    assert viv.scenes == ["a", "b"] and viv.current_scene == "b"


def test_numpy_after_bioimage_forgets_the_bioimage(viv):
    viv.set_image(FakeBioImage({"a": np.zeros((1, 2, 1, 64, 64), np.uint8), "b": np.zeros((1, 2, 1, 64, 64), np.uint8)}))
    viv.set_image(np.zeros((32, 32), np.uint8))
    assert viv._bridge_bioimage is None and viv.scenes == []


def test_real_tiff_via_bioio_on_viv(viv):
    bioio = pytest.importorskip("bioio")
    pytest.importorskip("bioio_tifffile")
    import pathlib
    path = pathlib.Path(__file__).parent.parent / "examples" / "image.tif"
    if not path.exists():
        pytest.skip("examples/image.tif missing")
    img = bioio.BioImage(str(path))
    viv.set_image(img)
    assert viv._zarr_source["mode"] == "bridge"
    assert (viv.height, viv.width) == (img.dims.Y, img.dims.X)
    viv._serve_chunk({"requestId": 1, "level": 0, "t": 0, "c": 0, "z": 0, "tx": 0, "ty": 0, "tileSize": 512})
    content, buffers = viv._sent[-1]
    assert content["ok"] and len(buffers[0]) == content["w"] * content["h"] * np.dtype(content["dtype"]).itemsize


# --- findings from the branch review ------------------------------------------


def test_same_shape_image_changes_zarr_source(viv):
    seen = []
    viv.observe(lambda ch: seen.append(ch["new"]), names=["_zarr_source"])
    viv.set_image(np.zeros((1, 1, 1, 64, 64), np.uint16))
    viv.set_image(np.ones((1, 1, 1, 64, 64), np.uint16))
    assert len(seen) == 2 and seen[0] != seen[1]          # the frontend must drop its tile caches
    assert seen[1]["gen"] == viv._bridge_gen


def test_bool_and_complex_arrays_on_viv(viv):
    mask = np.zeros((64, 64), bool)
    mask[:8] = True
    viv.set_image(mask)
    assert viv._zarr_source["dtype"] == "uint8"
    assert (viv._channel_settings[0]["data_min"], viv._channel_settings[0]["data_max"]) == (0.0, 1.0)
    viv.set_image(np.full((64, 64), 3 + 4j))
    assert viv._zarr_source["dtype"] == "float32"
    viv._serve_chunk({"requestId": 1, "level": 0, "tx": 0, "ty": 0, "tileSize": 512})
    content, buffers = viv._sent[-1]
    assert content["ok"] and set(np.frombuffer(buffers[0], "float32")) == {5.0}


def test_failed_attach_keeps_the_previous_image(viv):
    viv.set_image(np.zeros((1, 1, 1, 64, 64), np.uint16))
    before, gen, src = viv._bridge_image, viv._bridge_gen, dict(viv._zarr_source)

    class Broken:
        axes = ["t", "c", "z", "y", "x"]
        dtype = np.dtype("uint16")
        omero_channels: list = []

        class _L:
            shape, chunks, dtype = (1, 1, 1, 8, 8), (1, 1, 1, 8, 8), np.dtype("uint16")

            def __getitem__(self, idx):
                raise OSError("disk gone")

        levels = [_L()]

        def size(self, axis):
            return 8 if axis in "yx" else 1

    with pytest.raises(OSError):
        viv._attach_bridge(Broken())
    assert viv._bridge_image is before and viv._bridge_gen == gen and viv._zarr_source == src


def test_small_range_float_array_gets_a_real_window(viv):
    a = np.linspace(0, 0.3, 64 * 64, dtype=np.float64).reshape(64, 64)
    viv.set_image(a)
    ch = viv._channel_settings[0]
    assert ch["data_min"] == 0.0 and abs(ch["data_max"] - 0.3) < 1e-6 and 0.9 < ch["max"] <= 1.0


def test_large_array_still_gets_sampled_ranges():
    from anybioimage.chunk_source import ArraySource, sample_channel_ranges
    a = np.zeros((1, 1, 1, 9000, 9000), np.float32)       # lowest level 563 px, but force the cap
    a[0, 0, 0, :, :4500] = 0.25
    r = sample_channel_ranges(ArraySource(a), max_pixels=1000)
    assert r and r[0][0] == 0.0 and r[0][1] == 0.25
