"""Kernel-side pixel access on the bridged (viv) path: histogram, auto-contrast, SAM input."""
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


def _image():
    a = np.full((3, 2, 2, 600, 800), 100, np.uint16)
    a[1, 0, 1, :300] = 1000            # t=1, c=0, z=1: top half bright
    a[:, 1] = 500
    return a


def test_bridge_plane_reads_the_requested_plane(viv):
    a = _image()
    viv.set_image(a)
    np.testing.assert_array_equal(viv._bridge_plane(1, 0, 1), a[1, 0, 1])
    np.testing.assert_array_equal(viv._bridge_plane(0, 1, 0), a[0, 1, 0])


def test_bridge_plane_max_side_picks_a_lower_level(viv):
    viv.set_image(np.zeros((1, 1, 1, 4096, 2048), np.uint8))
    assert viv._bridge_plane(0, 0, 0, max_side=1024).shape == (1024, 512)
    assert viv._bridge_plane(0, 0, 0).shape == (4096, 2048)
    assert viv._bridge_plane(0, 0, 0, max_side=10).shape == (10, 5)       # lowest level, every 52nd pixel


def test_bridge_plane_on_store_without_c_axis(viv, v04_sloppy_store):
    viv.set_image(v04_sloppy_store)                       # axes t, z, y, x
    assert viv._bridge_plane(1, 0, 1).shape == (64, 96)
    with pytest.raises(IndexError):
        viv._bridge_plane(0, 3, 0)


def test_histogram_request_on_bridged_image(viv):
    viv.set_image(_image())
    viv.current_t, viv.current_z = 1, 1
    viv._histogram_request = {"channel": 0, "t": 1, "z": 1, "timestamp": 5}
    h = viv._histogram_data
    assert h["channel"] == 0 and h["timestamp"] == 5 and len(h["counts"]) == 256
    assert sum(h["counts"]) == 600 * 800
    assert h["counts"][0] == 300 * 800 and h["counts"][-1] == 300 * 800      # two populations


def test_auto_contrast_on_bridged_image(viv):
    a = np.zeros((1, 1, 1, 600, 800), np.uint16)
    a[0, 0, 0] = np.linspace(0, 4000, 800).astype(np.uint16)
    a[0, 0, 0, 0, 0] = 60000
    viv.set_image(a)
    viv._channel_settings = [{**viv._channel_settings[0], "min": 0.0, "max": 1.0}]
    viv._auto_contrast_request = {"channel": 0, "timestamp": 1}
    ch = viv._channel_settings[0]
    assert 0.0 <= ch["min"] < 0.01 and 0.05 < ch["max"] < 0.08       # ~4000 of 60000, hot pixel ignored


def test_sam_input_from_bridged_image(viv):
    a = _image()
    viv.set_image(a)
    viv.current_t, viv.current_z = 1, 1
    viv._sam_model = object()
    img = viv._prepare_sam_image()
    assert img.shape == (600, 800, 3) and img.dtype == np.uint8
    assert img[:300].mean() > img[300:].mean() + 20                    # the bright half is brighter


def test_sam_input_respects_channel_visibility(viv):
    a = _image()
    viv.set_image(a)
    viv.current_t, viv.current_z = 1, 1
    viv._sam_model = object()
    settings = [dict(c) for c in viv._channel_settings]
    settings[0]["visible"] = False
    viv._channel_settings = settings
    img = viv._prepare_sam_image()
    assert abs(float(img[:300].mean()) - float(img[300:].mean())) < 1  # only the flat channel is left


def test_viewer_height_trait(viv):
    assert viv.viewer_height == 560 and viv.canvas_height == 800
    v = BioImageViewer(viewer_height=720)
    assert v.viewer_height == 720
    assert v.trait_metadata("viewer_height", "sync") is True
    v.close()


def test_bridge_plane_max_side_strides_when_no_level_fits(viv):
    from anybioimage import ngff

    class Flat:                                   # one level only, like a flat zarr without a pyramid
        def __init__(self, a):
            self.a, self.shape, self.dtype, self.chunks = a, a.shape, a.dtype, (1, 1, 1, 512, 512)

        def __getitem__(self, idx):
            return self.a[idx]

    a = np.arange(1 * 1 * 1 * 3000 * 5000, dtype=np.uint32).reshape(1, 1, 1, 3000, 5000)
    img = ngff.NgffImage(group=None, version="0.4", axes=list("tczyx"), levels=[Flat(a)],
                         dtype=a.dtype, omero_channels=[{"label": "c"}])
    viv._attach_bridge(img)
    plane = viv._bridge_plane(0, 0, 0, max_side=2048)
    assert max(plane.shape) <= 2048 and plane.shape == (1000, 1667)
    np.testing.assert_array_equal(plane, a[0, 0, 0, ::3, ::3])
    assert viv._bridge_plane(0, 0, 0).shape == (3000, 5000)


def test_requests_for_a_plane_the_image_does_not_have_are_ignored(viv):
    viv.set_image(np.full((1, 1, 1, 64, 64), 7, np.uint16))
    viv._histogram_request = {"channel": 3, "t": 0, "z": 0, "timestamp": 1}      # no channel 3
    assert viv._histogram_data["counts"] == [0] * 256
    before = [dict(c) for c in viv._channel_settings]
    viv._auto_contrast_request = {"channel": 0, "t": 9, "z": 0, "timestamp": 2}  # no t=9
    assert viv._channel_settings == before


def test_viv_viewer_does_not_load_the_canvas2d_stylesheet(viv):
    assert ".bioimage-viewer" not in (viv._css or "")
    assert ".bioimage-viewer" in BioImageViewer()._css
