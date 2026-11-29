"""Image loading mixin for BioImageViewer."""

import base64
import copy
import logging
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from ..chunk_source import ArraySource, LazyPlaneSource, as_tczyx
from ..utils import (
    CHANNEL_COLORS,
    array_to_base64,
    array_to_fast_png_base64,
    composite_channels,
    normalize_image,
)

logger = logging.getLogger(__name__)

# If the full image array fits within this threshold, load it all into RAM eagerly.
_EAGER_LOAD_BYTES = 2 * 1024 ** 3  # 2 GB
_STATS_MAX_SIDE = 2048  # histogram / auto-contrast on the viv path read a level this size at most


def _private_bioimage(img):
    """Return a BioImage the viewer may switch between resolution levels.

    ``set_resolution_level`` changes the reader in place, so using the
    caller's object would change what their own ``img.dask_data`` returns.
    A shallow copy with its own copy of the reader keeps the level separate
    (file handles and caches are still shared). Always starts at level 0.
    """
    levels = getattr(img, "resolution_levels", None)
    if not isinstance(levels, (list, tuple)) or len(levels) <= 1:
        return img
    try:
        view = copy.copy(img)
        reader = getattr(img, "_reader", None)
        if reader is not None:
            view._reader = copy.copy(reader)
        if getattr(view, "current_resolution_level", 0) != 0:
            view.set_resolution_level(0)
        return view
    except Exception as e:  # unknown BioImage subclass: fall back to the original
        logger.debug("Could not copy BioImage, using it directly: %s", e)
        return img

_THUMBNAIL_MAX = 512  # Max dimension for tile-mode thumbnail (used as baseImage fallback)

_ZARR_SUFFIXES = (".zarr", ".ome.zarr")

_HTTP_SCHEMES = ("http://", "https://")
_KERNEL_SCHEMES = ("file://", "s3://", "gs://", "gcs://", "az://", "abfs://")


def _strip_zarr_suffix_candidate(s: str) -> str:
    return s.split("?", 1)[0].split("#", 1)[0].rstrip("/").lower()


def _points_into_zarr(s: str) -> bool:
    """True if any path segment is a ``.zarr``/``.ome.zarr`` store.

    Not just the last one: a plate FOV (``plate.zarr/B/2/8``), a labels group or
    any other subgroup is a perfectly good image to open, and that is how HCS
    field URLs are shared.
    """
    return any(part.endswith(_ZARR_SUFFIXES) for part in _strip_zarr_suffix_candidate(s).split("/"))


def _looks_like_zarr_url(s) -> bool:
    """True for http(s) strings pointing at a ``.zarr`` path — the only stores
    the browser can fetch directly (Viv path on the viv backend)."""
    if not isinstance(s, str) or not s.lower().startswith(_HTTP_SCHEMES):
        return False
    return _points_into_zarr(s)


def _looks_like_zarr_path(s) -> bool:
    """True for ``.zarr`` inputs only the kernel can open: local paths
    (``str``/``Path``) and fsspec URLs (``file://``, ``s3://``, ``gs://`` …).
    These go through the chunk bridge on the viv backend, bioio on Canvas2D."""
    from pathlib import Path

    if isinstance(s, Path):
        s = str(s)
    if not isinstance(s, str) or not s:
        return False
    lower = s.lower()
    if lower.startswith(_HTTP_SCHEMES):
        return False
    if "://" in lower and not lower.startswith(_KERNEL_SCHEMES):
        return False
    return _points_into_zarr(s)


def _channel_settings_from_omero(ome: dict, dim_c: int, dtype=None) -> list[dict]:
    """Build channel_settings dicts from an OME-Zarr omero block (or defaults).

    Produces a superset of the Canvas2D schema: the chrome reads
    {name,color,visible,min,max,data_min,data_max}; the Viv layer additionally
    reads {index,color_kind,lut,gamma}. min/max are normalized to [0,1] of the
    data range, matching the Canvas2D convention.
    """
    dtype_min = dtype_max = None
    if dtype is not None and np.issubdtype(np.dtype(dtype), np.integer):
        info = np.iinfo(np.dtype(dtype))
        dtype_min, dtype_max = float(info.min), float(info.max)
    omero = ome.get("omero") or {}
    omero_channels = omero.get("channels") or []
    out = []
    for i in range(dim_c):
        src = omero_channels[i] if i < len(omero_channels) else {}
        window = src.get("window") or {}
        omero_min = float(window.get("min", 0.0))
        omero_max = float(window.get("max", 65535.0))
        if dtype_min is not None:
            data_min, data_max = dtype_min, dtype_max
        else:
            data_min, data_max = omero_min, omero_max
        start = float(window.get("start", omero_min))
        end = float(window.get("end", omero_max))
        # Normalize against the same data range stored in the dict, so the
        # frontend's reconstruction data_min + v*(data_max-data_min) lands on
        # the OMERO start/end intensities exactly.
        span = (data_max - data_min) if data_max > data_min else 1.0
        vmin = max(0.0, (start - data_min) / span)
        vmax = min(1.0, (end - data_min) / span)
        color_hex = src.get("color")
        if color_hex:
            color = color_hex if color_hex.startswith("#") else f"#{color_hex}"
        else:
            # Same fallback as the Canvas2D path (_set_bioimage): a lone channel
            # is greyscale, not tinted, and multichannel follows CHANNEL_COLORS —
            # so a store without an omero block looks identical on both backends.
            color = "#ffffff" if dim_c == 1 else CHANNEL_COLORS[i % len(CHANNEL_COLORS)]
        out.append({
            "index": i,
            "name": src.get("label", f"Ch {i}"),
            "visible": True,
            "color_kind": "solid",
            "color": color,
            "lut": "viridis",
            "data_min": data_min,
            "data_max": data_max,
            "min": vmin,
            "max": vmax,
            "gamma": 1.0,
        })
    return out


def _fetch_zarr_ome_metadata(url: str, headers: dict):
    """Fetch the OME block + level-0 array meta of an http(s) zarr root.

    Returns ``(ome, axes, shape, dtype_str)``. ``ome`` is the NGFF block
    (top-level attrs for v0.4, ``attrs["ome"]`` for v0.5) so
    ``_channel_settings_from_omero`` finds ``omero`` in both layouts.
    Raises on network error / unparseable JSON.
    """
    from .. import ngff

    attrs = ngff.fetch_http_attrs(url, headers)
    _, ome = ngff.parse_ome_attrs(attrs)
    multiscales = ome.get("multiscales") or []
    axes, shape, dtype_str = [], [], "uint16"
    if isinstance(multiscales, list) and multiscales and isinstance(multiscales[0], dict):
        datasets = multiscales[0].get("datasets") or []
        path = datasets[0].get("path") if datasets and isinstance(datasets[0], dict) else None
        if path is not None:
            try:
                shape, dtype_str = ngff.fetch_http_array_meta(url, str(path), headers)
            except Exception as e:
                logger.debug("array meta fetch failed for %s/%s: %s", url, path, e)
        if shape:
            axes = ngff.axes_from_multiscale(multiscales[0], len(shape))
    return ome, axes, shape, dtype_str


def _zarr_url_is_plate(url: str, headers: dict) -> bool:
    """True if the http(s) zarr root is an HCS plate (v0.4 or v0.5 layout).
    An unreachable host raises ``ConnectionError`` (nothing downstream can
    succeed, and its own error would be less clear). Other fetch/parse errors
    return False so the caller's normal path surfaces its own error instead
    of masking it as "not a plate"."""
    from .. import ngff

    try:
        _, ome = ngff.parse_ome_attrs(ngff.fetch_http_attrs(url, headers or {}))
    except ConnectionError:
        raise
    except Exception:
        return False
    return ngff.is_plate_attrs(ome)


def _thumbnail(arr: np.ndarray, max_size: int = _THUMBNAIL_MAX) -> np.ndarray:
    """Downsample array to fit within max_size using nearest-neighbor sampling."""
    h, w = arr.shape[:2]
    scale = max_size / max(h, w)
    if scale >= 1.0:
        return arr
    new_h, new_w = max(1, int(h * scale)), max(1, int(w * scale))
    ys = (np.arange(new_h) * h / new_h).astype(np.int32)
    xs = (np.arange(new_w) * w / new_w).astype(np.int32)
    return arr[ys[:, None], xs] if arr.ndim == 2 else arr[ys[:, None], xs, :]


class ImageLoadingMixin:
    """Mixin class providing image loading functionality for BioImageViewer.

    This mixin handles loading images from numpy arrays and BioImage objects,
    including support for multi-dimensional data (5D: TCZYX), lazy loading,
    tile-based rendering, and slice caching.

    Attributes expected to be defined by the main class:
        - _bioimage: Reference to BioImage object for lazy loading
        - _slice_cache: LRU cache for slice data
        - _slice_cache_max_size: Max number of cached slices
        - _tile_cache: Cache for rendered tiles
        - _tile_cache_max_size: Max cached tiles
        - _prefetch_executor: ThreadPoolExecutor for background prefetching
        - _image_array: Current image array (for SAM integration)
        - _channel_settings: List of channel settings dicts
        - dim_t, dim_c, dim_z: Dimension sizes
        - current_t, current_c, current_z: Current positions
        - current_resolution: Current resolution level
        - width, height: Image dimensions
        - image_data: Base64 encoded image data (traitlet)
        - _preview_mode: Preview mode flag (traitlet)
        - _tile_size: Tile size (traitlet)
        - _tiles_data: Tiles data dict (traitlet)
        - resolution_levels: List of resolution levels (traitlet)
        - scenes: List of scenes (traitlet)
        - current_scene: Current scene name (traitlet)
    """

    def set_image(self, data, headers: dict | None = None, storage_options: dict | None = None):
        """Set the base image from a numpy array, BioImage object, OME-Zarr
        path/URL, or ``zarr.Group``.

        Args:
            data: numpy array, BioImage, ``zarr.Group``, local ``.zarr`` path
                  (``str``/``Path``), ``s3://``/``gs://``/``file://`` zarr URL,
                  or ``http(s)`` URL ending in ``.zarr`` / ``.ome.zarr``.
            headers: optional HTTP headers for http(s) zarr URLs (auth etc.).
            storage_options: optional fsspec options for ``s3://``/``gs://``
                  stores (credentials, ``anon``, endpoints).
        """
        backend = getattr(self, "_render_backend", "canvas2d")

        # zarr is an optional extra. If it was never imported, ``data`` cannot
        # be a zarr.Group, so plain arrays never trigger the import.
        zarr = sys.modules.get("zarr")
        is_group = zarr is not None and isinstance(data, zarr.Group)
        if is_group or _looks_like_zarr_path(data):
            self._set_zarr_path(data, storage_options, backend)
            return

        if _looks_like_zarr_url(data):
            if _zarr_url_is_plate(data, headers or {}):
                raise ValueError(
                    f"{data} is an HCS plate, not a single image. "
                    f"Use viewer.set_plate(url) instead of set_image(url) — "
                    f"it adds Well/FOV selectors for plate navigation."
                )
            viv_error = None
            if backend == "viv":
                try:
                    self._set_zarr_url(data, headers or {})
                    return
                except ConnectionError:
                    raise
                except Exception as e:
                    viv_error = e
                    logger.info(
                        "Viv zarr metadata load failed (%s); falling back to Canvas2D", e
                    )
            try:
                self._set_zarr_url_canvas2d(data)
            except ImportError as e:
                if viv_error is None:
                    raise
                # The fallback is unavailable without the zarr extra; the viv
                # failure is the real cause, so report that one.
                raise ValueError(
                    f"Could not open {data} on the viv backend: {viv_error}"
                ) from e
            return
        is_bioimage = hasattr(data, "dims") and hasattr(data, "dask_data")
        if backend == "viv" and not is_bioimage:
            self._attach_source(ArraySource(as_tczyx(data)))
            return
        if backend == "viv":
            self._set_bioimage_bridge(_private_bioimage(data))
            return
        if is_bioimage:
            self._set_bioimage(data)
        else:
            self._set_numpy_image(data)

    def _attach_source(self, src) -> None:
        """Serve an array-backed chunk source through the bridge (viv backend)."""
        with self.hold_trait_notifications():
            self.resolution_levels = []
            self.current_resolution = 0
            self._level_shape = []
            self.scenes = []
        self._attach_bridge(src)

    def _set_bioimage_bridge(self, img) -> None:
        """Serve the current scene of a BioImage through the bridge (viv backend).

        Small images are read into RAM once; larger ones stay lazy, one level
        per native resolution level, read a plane at a time.
        """
        try:
            names = [str(n) for n in (img.channel_names or [])]
        except Exception:
            names = []
        d = img.dims
        try:
            itemsize = np.dtype(img.dtype).itemsize
        except (TypeError, AttributeError):
            itemsize = 2
        src = None
        if d.T * d.C * d.Z * d.Y * d.X * itemsize <= _EAGER_LOAD_BYTES:
            try:
                arr = np.asarray(img.get_image_dask_data("TCZYX").compute())
                src = ArraySource(arr, channel_names=names)
            except Exception as e:
                logger.warning("Eager load failed, falling back to lazy loading: %s", e)
        if src is None:
            native = getattr(img, "resolution_levels", None)
            n_levels = len(native) if isinstance(native, (list, tuple)) and len(native) > 1 else 1
            levels = []
            for i in range(n_levels):
                if n_levels > 1:
                    img.set_resolution_level(native[i])
                levels.append(img.get_image_dask_data("TCZYX"))
            if n_levels > 1:
                img.set_resolution_level(native[0])
            src = LazyPlaneSource(levels, levels[0].dtype, channel_names=names)
        self._attach_source(src)
        self._bridge_bioimage = img
        scenes = [str(s) for s in (getattr(img, "scenes", None) or [])]
        if scenes:
            with self.hold_trait_notifications():
                self.scenes = scenes
                self.current_scene = str(getattr(img, "current_scene", scenes[0]))

    def _set_zarr_path(self, data, storage_options: dict | None, backend: str) -> None:
        """Kernel-openable zarr (local / fsspec / Group): chunk bridge on viv,
        bioio on Canvas2D. Plates raise; other viv failures fall back to bioio;
        a missing fsspec backend (ImportError) is surfaced, not swallowed."""
        from .. import ngff

        zarr = ngff.require_zarr()

        if backend == "viv":
            try:
                img = ngff.open_image(data, storage_options)
            except ngff.PlateError as e:
                raise ValueError(
                    f"{e} — it adds Well/FOV selectors for plate navigation."
                ) from e
            except ImportError:
                raise
            except Exception as e:
                logger.info("Viv chunk-bridge open failed (%s); falling back to Canvas2D", e)
            else:
                self._attach_bridge(img)
                return
        if isinstance(data, zarr.Group):
            raise TypeError("zarr.Group input requires BioImageViewer(render_backend='viv')")
        self._set_zarr_url_canvas2d(str(data), storage_options)

    def _set_zarr_url(self, url: str, headers: dict) -> None:
        """Viv path: fetch OME metadata once, populate dim/channel traitlets,
        and hand chunk fetching + rendering to the browser via _zarr_source.
        No precompute, no composites, no PNG encoding."""
        url = url.rstrip("/")
        zattrs, axes, shape, dtype_str = _fetch_zarr_ome_metadata(url, headers or {})
        if not axes or not shape:
            raise ValueError(
                f"No usable multiscales axes/shape metadata at {url}; "
                "not renderable via browser-direct zarr"
            )

        def _dim(name: str) -> int:
            if name in axes:
                i = axes.index(name)
                if i < len(shape):
                    return int(shape[i])
            return 1

        dim_c = _dim("c")
        channels = _channel_settings_from_omero(zattrs, dim_c, dtype_str)

        # Cancel any running Canvas2D precompute (same idiom as _start_precompute).
        if getattr(self, "_precompute_event", None) is not None:
            self._precompute_event.set()
        self._precompute_future = None
        self._full_array = None
        self._bioimage = None
        if hasattr(self, "_detach_bridge"):
            self._detach_bridge()

        with self.hold_trait_notifications():
            self.dim_t = _dim("t")
            self.dim_c = dim_c
            self.dim_z = _dim("z")
            self.height = _dim("y")
            self.width = _dim("x")
            self._level_shape = []
            self.current_t = 0
            self.current_z = 0
            self._channel_settings = channels
            self.image_data = ""
            # Re-arm the readiness flag so fixtures can block on the NEW image
            # rendering, not a stale True from a previous load.
            self._render_ready = False
        self._zarr_source = {"mode": "url", "url": url, "headers": headers or {}}
        logger.info("Viv backend: browser-direct zarr source set to %s", url)

    def _set_zarr_url_canvas2d(self, url: str, storage_options: dict | None = None) -> None:
        """Canvas2D path for zarr URLs: load through bioio as before.
        ``storage_options`` (fsspec credentials/options for s3://, gs://, etc.)
        is forwarded to bioio via ``fs_kwargs`` when both BioImage and the
        ome-zarr reader accept it."""
        from .. import ngff

        BioImage, Reader = ngff.require_bioio_zarr()
        self._set_bioimage(BioImage(url, reader=Reader, fs_kwargs=storage_options or {}))

    def _set_numpy_image(self, data: np.ndarray):
        """Set the base image from a numpy array (any shape, up to 5D).

        Shape inference: 2D→(1,1,1,Y,X); 3D with last dim ≤4 → (1,C,1,Y,X) treating as HWC;
        3D otherwise → (1,C,1,Y,X) treating as CYX; 4D → (1,C,Z,Y,X); 5D → TCZYX.
        """
        if getattr(self, "_zarr_source", None):
            self._zarr_source = {}
            if hasattr(self, "_detach_bridge"):
                self._detach_bridge()
        arr = as_tczyx(data)

        if not arr.flags["C_CONTIGUOUS"]:
            arr = np.ascontiguousarray(arr)

        n_t, n_c, n_z, n_y, n_x = arr.shape
        channel_ranges = self._compute_channel_ranges_from_array(arr)

        with self.hold_trait_notifications():
            self.height, self.width = n_y, n_x
            self.dim_t = n_t
            self.dim_c = n_c
            self.dim_z = n_z
            self.current_t = 0
            self.current_c = 0
            self.current_z = 0
            self.resolution_levels = []
            self.current_resolution = 0
            self._level_shape = []
            self.scenes = []
            self._bioimage = None
            self._raw_numpy_array = None
            self._pyramid = None
            self._pyramid_has_native = False
            self._full_array = arr

            channel_settings = []
            for i in range(n_c):
                abs_min, abs_max, _lo, _hi = channel_ranges.get(i, (0.0, 1.0, 0.0, 1.0))
                channel_settings.append({
                    "name": f"Channel {i}",
                    "color": "#ffffff" if n_c == 1 else CHANNEL_COLORS[i % len(CHANNEL_COLORS)],
                    "visible": True,
                    "min": 0.0,
                    "max": 1.0,
                    "data_min": abs_min,
                    "data_max": abs_max,
                })
            self._channel_settings = channel_settings

        # SAM: store first slice for segmentation
        self._image_array = arr[0, 0, 0]

        bytes_per_composite = n_y * n_x * 3
        mem_limit = 512 * 1024 * 1024
        self._composite_cache_max_size = max(64, min(n_t * n_z, mem_limit // max(bytes_per_composite, 1), 1024))

        self._update_slice()
        self._start_precompute()

    def _set_bioimage(self, img):
        """Set the base image from a BioImage object with lazy loading support.

        Args:
            img: A BioImage object from bioio
        """
        if getattr(self, "_zarr_source", None):
            self._zarr_source = {}
            if hasattr(self, "_detach_bridge"):
                self._detach_bridge()
        self._bioimage = _private_bioimage(img)
        img = self._bioimage
        self._full_array = None

        # Pre-load full array into RAM if it fits (avoids per-slice zarr I/O during navigation)
        try:
            itemsize = np.dtype(img.dtype).itemsize
        except (TypeError, AttributeError):
            itemsize = 2  # conservative fallback (uint16)
        nbytes = img.dims.T * img.dims.C * img.dims.Z * img.dims.Y * img.dims.X * itemsize
        eager_array = None
        if nbytes <= _EAGER_LOAD_BYTES:
            try:
                arr = img.get_image_dask_data("TCZYX").compute()
                if not arr.dtype.isnative:
                    arr = np.ascontiguousarray(arr.astype(arr.dtype.newbyteorder("=")))
                eager_array = arr
            except Exception as e:
                logger.warning("Eager load failed, falling back to lazy loading: %s", e)

        if eager_array is not None:
            channel_ranges = self._compute_channel_ranges_from_array(eager_array)
        else:
            channel_ranges = self._compute_channel_ranges(img)

        # Batch all traitlet assignments to suppress intermediate observer callbacks
        with self.hold_trait_notifications():
            # Extract dimension sizes (BioImage uses TCZYX order)
            self.dim_t = img.dims.T
            self.dim_c = img.dims.C
            self.dim_z = img.dims.Z
            self.height = img.dims.Y
            self.width = img.dims.X

            # Pre-set tile mode for large images so _update_slice skips full PNG encoding
            if img.dims.Y * img.dims.X >= 1024 * 1024:
                self._use_tile_mode = True

            # Reset current positions
            self.current_t = 0
            self.current_c = 0
            self.current_z = 0

            # Read channel names from OME metadata if available
            try:
                raw_names = img.channel_names if hasattr(img, "channel_names") else None
                channel_names = list(raw_names) if raw_names else []
            except Exception:
                channel_names = []

            # Initialize channel settings with default colors and global ranges
            channel_settings = []
            for i in range(self.dim_c):
                range_data = channel_ranges.get(i, (0.0, 1.0, 0.0, 1.0))
                abs_min, abs_max, display_lo, display_hi = range_data
                span = abs_max - abs_min
                vmin = max(0.0, (display_lo - abs_min) / span) if span > 0 else 0.0
                vmax = min(1.0, (display_hi - abs_min) / span) if span > 0 else 1.0
                name = channel_names[i] if i < len(channel_names) else f"Channel {i}"
                channel_settings.append({
                    "name": name,
                    "color": "#ffffff" if self.dim_c == 1 else CHANNEL_COLORS[i % len(CHANNEL_COLORS)],
                    "visible": True,
                    "min": vmin,
                    "max": vmax,
                    "data_min": abs_min,
                    "data_max": abs_max,
                })
            self._channel_settings = channel_settings

            # Extract resolution levels if available
            if hasattr(img, "resolution_levels") and img.resolution_levels:
                self.resolution_levels = list(img.resolution_levels)
            else:
                self.resolution_levels = []
            self.current_resolution = 0
            self._level_shape = []

            # Extract scenes if available
            if hasattr(img, "scenes") and img.scenes:
                self.scenes = list(img.scenes)
                self.current_scene = img.current_scene if hasattr(img, "current_scene") else ""
            else:
                self.scenes = []

            # Set full array inside hold so _clear_caches from scene/resolution observers can't wipe it
            self._full_array = eager_array

            # Build synthetic pyramid for flat files (no native resolution levels)
            has_native = (
                hasattr(img, "resolution_levels")
                and isinstance(img.resolution_levels, (list, tuple))
                and len(img.resolution_levels) > 1
            )
            if eager_array is not None and not has_native:
                levels = [eager_array]
                for step in [2, 4]:
                    h, w = eager_array.shape[3] // step, eager_array.shape[4] // step
                    if h < 256 or w < 256:
                        break
                    levels.append(None)  # materialised on demand
                self._pyramid = levels
                self._pyramid_has_native = False
                self.resolution_levels = list(range(len(levels)))
            else:
                self._pyramid = None
                self._pyramid_has_native = has_native

        # Dynamic composite cache sizing: fit as many T×Z composites as memory allows
        bytes_per_composite = self.height * self.width * 3
        mem_limit = 512 * 1024 * 1024  # 512 MB budget
        max_by_memory = mem_limit // max(bytes_per_composite, 1)
        self._composite_cache_max_size = max(64, min(self.dim_t * self.dim_z, max_by_memory, 1024))

        self._update_slice()
        self._start_precompute()

    def _compute_channel_ranges(self, img) -> dict[int, tuple[float, float, float, float]]:
        """Compute global min/max ranges for each channel by sampling slices.

        Samples slices across T and Z dimensions to estimate the global data range
        for consistent normalization across all tiles, timeframes, and z-stacks.

        Args:
            img: A BioImage object

        Returns:
            Dictionary mapping channel index to (min, max) tuple
        """
        channel_ranges = {}

        # Sample strategy: sample first, middle, and last T/Z positions
        t_samples = list(set([0, self.dim_t // 2, self.dim_t - 1]))
        z_samples = list(set([0, self.dim_z // 2, self.dim_z - 1]))

        for c in range(self.dim_c):
            samples = []

            for t in t_samples:
                for z in z_samples:
                    try:
                        slice_data = img.get_image_dask_data("YX", T=t, C=c, Z=z).compute()
                        samples.append(slice_data.ravel())
                    except Exception:
                        logger.debug("Failed to load sample slice T=%d C=%d Z=%d", t, c, z)
                        continue

            if not samples:
                channel_ranges[c] = (0.0, 1.0, 0.0, 1.0)
                continue

            combined = np.concatenate(samples)
            abs_min = float(combined.min())
            abs_max = float(combined.max())
            display_lo = float(np.percentile(combined, 0.35))
            display_hi = float(np.percentile(combined, 99.65))
            if display_hi <= display_lo:
                display_lo, display_hi = abs_min, abs_max

            channel_ranges[c] = (abs_min, abs_max, display_lo, display_hi)

        return channel_ranges

    def _compute_channel_ranges_from_array(self, arr: np.ndarray) -> dict[int, tuple[float, float, float, float]]:
        """Compute absolute range and display window per channel from a TCZYX array.

        Returns (abs_min, abs_max, display_lo, display_hi) per channel where
        abs_min/abs_max span the full data range (no clipping) and display_lo/hi
        are p0.35/p99.65 percentiles (Fiji default) used to set the initial contrast window.
        """
        channel_ranges = {}
        for c in range(arr.shape[1]):
            ch = arr[:, c, :, :, :].ravel()
            abs_min = float(ch.min())
            abs_max = float(ch.max())
            lo = float(np.percentile(ch, 0.35))
            hi = float(np.percentile(ch, 99.65))
            if hi <= lo:
                lo, hi = abs_min, abs_max
            channel_ranges[c] = (abs_min, abs_max, lo, hi)
        return channel_ranges

    def _get_pyramid_level(self, level: int) -> np.ndarray:
        """Return (and materialise if needed) the TCZYX array for a synthetic pyramid level."""
        if level == 0 or self._pyramid is None:
            return self._full_array
        if self._pyramid[level] is None:
            step = 2 ** level
            self._pyramid[level] = np.ascontiguousarray(
                self._full_array[:, :, :, ::step, ::step]
            )
        return self._pyramid[level]

    def _has_pixels(self) -> bool:
        """True when the kernel can read planes of the current image."""
        return (self._full_array is not None or self._bioimage is not None
                or getattr(self, "_bridge_image", None) is not None)

    def _get_slice_cached(self, t: int, c: int, z: int) -> np.ndarray:
        """Get slice data from cache or load from disk.

        Args:
            t: Time index
            c: Channel index
            z: Z-slice index

        Returns:
            2D numpy array of slice data
        """
        if getattr(self, "_bridge_image", None) is not None:
            # Viv path: statistics only, so a level of at most 2048 px is enough.
            return self._bridge_plane(t, c, z, max_side=_STATS_MAX_SIDE)
        if self._full_array is not None:
            pyramid = getattr(self, "_pyramid", None)
            pyramid_has_native = getattr(self, "_pyramid_has_native", False)
            if pyramid is not None and not pyramid_has_native:
                return self._get_pyramid_level(self.current_resolution)[t, c, z]
            return self._full_array[t, c, z]

        cache_key = (t, c, z)
        if cache_key in self._slice_cache:
            return self._slice_cache[cache_key]

        ch_data = self._bioimage.get_image_dask_data("YX", T=t, C=c, Z=z).compute()

        if len(self._slice_cache) >= self._slice_cache_max_size:
            del self._slice_cache[next(iter(self._slice_cache))]

        self._slice_cache[cache_key] = ch_data
        return ch_data

    def _get_composite_slice(self, t: int, z: int) -> np.ndarray | None:
        """Return the full composited RGB slice for (t, z), using a cache.

        Compositing once per slice is far faster than compositing per tile,
        since normalize/blend only runs once regardless of how many tiles are requested.
        """
        composite_cache: dict = getattr(self, "_composite_cache", {})
        composite_cache_lock = getattr(self, "_composite_cache_lock", None)
        cache_key = (t, z, self.current_resolution)

        if composite_cache_lock is not None:
            with composite_cache_lock:
                if cache_key in composite_cache:
                    return composite_cache[cache_key]
        elif cache_key in composite_cache:
            return composite_cache[cache_key]

        visible_indices = [
            i for i, ch in enumerate(self._channel_settings)
            if ch.get("visible", True)
        ]
        if not visible_indices:
            return None

        # Fetch all channels in parallel — each is an independent S3 GET for remote zarr
        n_workers = min(len(visible_indices), 4)
        with ThreadPoolExecutor(max_workers=n_workers) as executor:
            futures = {executor.submit(self._get_slice_cached, t, i, z): i for i in visible_indices}
            channel_data = {futures[f]: f.result() for f in futures}

        visible_channels, colors, mins, maxs, data_mins, data_maxs = [], [], [], [], [], []
        for i in visible_indices:
            ch_data = channel_data[i]
            if ch_data is None or ch_data.size == 0:
                continue
            ch_settings = self._channel_settings[i]
            visible_channels.append(ch_data)
            colors.append(ch_settings.get("color", "#ffffff"))
            mins.append(ch_settings.get("min", 0.0))
            maxs.append(ch_settings.get("max", 1.0))
            data_mins.append(ch_settings.get("data_min"))
            data_maxs.append(ch_settings.get("data_max"))

        if not visible_channels:
            return None

        result = composite_channels(visible_channels, colors, mins, maxs, data_mins, data_maxs)

        composite_cache_max: int = getattr(self, "_composite_cache_max_size", 64)
        if composite_cache_lock is not None:
            with composite_cache_lock:
                if cache_key not in composite_cache:  # re-check inside lock
                    if len(composite_cache) >= composite_cache_max:
                        del composite_cache[next(iter(composite_cache))]
                    composite_cache[cache_key] = result
        else:
            if len(composite_cache) >= composite_cache_max:
                del composite_cache[next(iter(composite_cache))]
            composite_cache[cache_key] = result
        return result

    def _get_tile(self, t: int, z: int, tile_x: int, tile_y: int):
        """Get a single tile as raw RGBA bytes (much faster than PNG).

        Args:
            t: Time index
            z: Z-slice index
            tile_x: Tile X coordinate
            tile_y: Tile Y coordinate

        Returns:
            Dictionary with tile data {w, h, data} or None if tile is empty
        """
        cache_key = (t, z, tile_x, tile_y, self.current_resolution)
        tile_cache_lock = getattr(self, "_tile_cache_lock", None)

        if tile_cache_lock is not None:
            with tile_cache_lock:
                if cache_key in self._tile_cache:
                    return self._tile_cache[cache_key]
        elif cache_key in self._tile_cache:
            return self._tile_cache[cache_key]

        level_h, level_w = self._level_hw()
        y_start = tile_y * self._tile_size
        x_start = tile_x * self._tile_size
        if y_start >= level_h or x_start >= level_w:
            return None

        y_end = min(y_start + self._tile_size, level_h)
        x_end = min(x_start + self._tile_size, level_w)

        composite = self._get_composite_slice(t, z)
        if composite is None:
            return None
        region = composite[y_start:y_end, x_start:x_end]
        if region.size == 0:
            return None
        h, w = region.shape[:2]

        use_jpeg = getattr(self, "use_jpeg_tiles", False)
        if use_jpeg:
            from io import BytesIO

            from PIL import Image as PILImage
            buf = BytesIO()
            PILImage.fromarray(region, mode="RGB").save(buf, format="JPEG", quality=85, optimize=False)
            tile_data = {"w": w, "h": h, "data": base64.b64encode(buf.getvalue()).decode("utf-8"), "fmt": "jpeg"}
        else:
            # Convert RGB to RGBA (add alpha channel)
            rgba = np.zeros((h, w, 4), dtype=np.uint8)
            rgba[:, :, :3] = region
            rgba[:, :, 3] = 255
            # Raw bytes are ~10x faster than PNG encoding
            tile_data = {"w": w, "h": h, "data": base64.b64encode(rgba.tobytes()).decode("utf-8")}

        if tile_cache_lock is not None:
            with tile_cache_lock:
                if cache_key not in self._tile_cache:  # re-check inside lock
                    if len(self._tile_cache) >= self._tile_cache_max_size:
                        del self._tile_cache[next(iter(self._tile_cache))]
                    self._tile_cache[cache_key] = tile_data
        else:
            if len(self._tile_cache) >= self._tile_cache_max_size:
                del self._tile_cache[next(iter(self._tile_cache))]
            self._tile_cache[cache_key] = tile_data

        return tile_data

    def _on_tile_request(self, change):
        """Handle tile request from JavaScript.

        Args:
            change: Traitlet change dict with 'new' containing the tile request
        """
        start_total = time.perf_counter()

        request = change.get("new")
        if not request or (self._bioimage is None and self._full_array is None):
            return

        t = request.get("t", self.current_t)
        z = request.get("z", self.current_z)
        tiles_data = {}
        num_cached, num_generated = 0, 0

        for tile_info in request.get("tiles", []):
            tx, ty = tile_info.get("tx"), tile_info.get("ty")
            if tx is not None and ty is not None:
                cache_key = (t, z, tx, ty, self.current_resolution)
                was_cached = cache_key in self._tile_cache
                tile_data = self._get_tile(t, z, tx, ty)
                if tile_data:
                    tiles_data[f"{t}_{z}_{tx}_{ty}"] = tile_data
                    if was_cached:
                        num_cached += 1
                    else:
                        num_generated += 1

        elapsed = (time.perf_counter() - start_total) * 1000
        logger.debug("%d new + %d cached tiles in %.0fms", num_generated, num_cached, elapsed)
        # Echo the request id: the frontend sends one request at a time and
        # this marks it answered (also when no tile was in bounds).
        tiles_data["_req"] = request.get("id")
        self._tiles_data = tiles_data

    def _prefetch_slice(self, t: int, c: int, z: int) -> None:
        """Prefetch a slice into the cache (background thread).

        Args:
            t: Time index
            c: Channel index
            z: Z-slice index
        """
        if self._bioimage is None:
            return
        cache_key = (t, c, z)
        if cache_key in self._slice_cache:
            return
        try:
            ch_data = self._bioimage.get_image_dask_data("YX", T=t, C=c, Z=z).compute()
            if len(self._slice_cache) < self._slice_cache_max_size:
                self._slice_cache[cache_key] = ch_data
        except Exception:
            logger.debug("Prefetch failed for T=%d C=%d Z=%d", t, c, z)

    def _prefetch_tiles_for_slice(self, t: int, z: int) -> None:
        """Pre-render all tiles for a (t, z) slice into the tile cache."""
        if self._bioimage is None:
            return
        level_h, level_w = self._level_hw()
        n_tiles_x = (level_w + self._tile_size - 1) // self._tile_size
        n_tiles_y = (level_h + self._tile_size - 1) // self._tile_size
        for ty in range(n_tiles_y):
            for tx in range(n_tiles_x):
                cache_key = (t, z, tx, ty, self.current_resolution)
                if cache_key not in self._tile_cache:
                    try:
                        self._get_tile(t, z, tx, ty)
                    except Exception:
                        pass

    def _get_viewport_tile_ranges(self) -> tuple[int, int, int, int] | None:
        """Return (tx_start, ty_start, tx_end, ty_end) from the last JS viewport report, or None."""
        vp = getattr(self, "_viewport_tiles", {})
        if not vp:
            return None
        try:
            return (int(vp["tx0"]), int(vp["ty0"]), int(vp["tx1"]), int(vp["ty1"]))
        except (KeyError, TypeError, ValueError):
            return None

    def _precompute_all_composites(self, cancel_event) -> None:
        """Background task: composite all (t,z) slices and pre-render their tiles.

        Strategy:
          Pass 1 — viewport tiles only, all T/Z slices, sorted by distance from current.
                    This makes Z/T scrubbing instant for whatever the user is looking at.
          Pass 2 — remaining (non-viewport) tiles for all slices.
                    Fills the full cache in the background.

        Only runs when _full_array is in RAM. Cancelled via cancel_event.
        """
        if self._full_array is None:
            return

        t_center, z_center = self.current_t, self.current_z
        res = self.current_resolution

        level_h, level_w = self._level_hw()
        n_tiles_x = (level_w + self._tile_size - 1) // self._tile_size
        n_tiles_y = (level_h + self._tile_size - 1) // self._tile_size

        slices = sorted(
            [(t, z) for t in range(self.dim_t) for z in range(self.dim_z)],
            key=lambda tz: abs(tz[0] - t_center) + abs(tz[1] - z_center),
        )
        total = len(slices)
        report_every = max(1, total // 10)

        vp = self._get_viewport_tile_ranges()
        if vp:
            vp_tx0, vp_ty0, vp_tx1, vp_ty1 = vp
            viewport_tiles = [
                (tx, ty)
                for ty in range(max(0, vp_ty0), min(n_tiles_y, vp_ty1))
                for tx in range(max(0, vp_tx0), min(n_tiles_x, vp_tx1))
            ]
            offscreen_tiles = [
                (tx, ty)
                for ty in range(n_tiles_y)
                for tx in range(n_tiles_x)
                if (tx, ty) not in set(viewport_tiles)
            ]
        else:
            # No viewport info yet — treat everything as viewport
            viewport_tiles = [(tx, ty) for ty in range(n_tiles_y) for tx in range(n_tiles_x)]
            offscreen_tiles = []

        # Pass 1: viewport tiles across all slices — makes Z/T scrubbing instant
        def _process_pass1(tz):
            t, z = tz
            if cancel_event.is_set():
                return
            if (t, z, res) not in self._composite_cache:
                try:
                    self._get_composite_slice(t, z)
                except Exception:
                    pass
            for tx, ty in viewport_tiles:
                if cancel_event.is_set():
                    return
                if (t, z, tx, ty, res) not in self._tile_cache:
                    try:
                        self._get_tile(t, z, tx, ty)
                    except Exception:
                        pass

        with ThreadPoolExecutor(max_workers=4) as pool:
            for i, _ in enumerate(pool.map(_process_pass1, slices)):
                if cancel_event.is_set():
                    pool.shutdown(wait=False, cancel_futures=True)
                    return
                if (i + 1) % report_every == 0:
                    self._cache_progress = (i + 1) / total / 2  # Pass 1 = first half

        # Pass 2: off-screen tiles for all slices (background fill)
        def _process_pass2(tz):
            t, z = tz
            if cancel_event.is_set():
                return
            for tx, ty in offscreen_tiles:
                if cancel_event.is_set():
                    return
                if (t, z, tx, ty, res) not in self._tile_cache:
                    try:
                        self._get_tile(t, z, tx, ty)
                    except Exception:
                        pass

        with ThreadPoolExecutor(max_workers=4) as pool:
            for i, _ in enumerate(pool.map(_process_pass2, slices)):
                if cancel_event.is_set():
                    pool.shutdown(wait=False, cancel_futures=True)
                    return
                if (i + 1) % report_every == 0:
                    self._cache_progress = 0.5 + (i + 1) / total / 2  # Pass 2 = second half

        self._cache_progress = 1.0

    def _precompute_composites_remote(self, cancel_event, axis: str) -> None:
        """Precompute composites along one axis for remote zarr (no full-array in RAM).

        axis='t': all T at current_z — time-series playback mode
        axis='z': all Z at current_t — z-scan mode

        Fetches up to _REMOTE_PRECOMPUTE_WORKERS (t,z) pairs concurrently. Each pair
        itself uses parallel channel fetching, so total concurrent S3 GETs =
        workers × channels (e.g. 4 × 2 = 8).

        Slices are sorted nearest-first so the pool prioritises the most useful frames.
        """
        _REMOTE_PRECOMPUTE_WORKERS = 4

        if self._bioimage is None:
            return
        res = self.current_resolution

        if axis == "t":
            fixed_z = self.current_z
            candidates = sorted(range(self.dim_t), key=lambda t: abs(t - self.current_t))
            pairs = [(t, fixed_z) for t in candidates]
        else:
            fixed_t = self.current_t
            candidates = sorted(range(self.dim_z), key=lambda z: abs(z - self.current_z))
            pairs = [(fixed_t, z) for z in candidates]

        def _fetch_one(tz):
            if cancel_event.is_set():
                return
            t, z = tz
            if (t, z, res) not in self._composite_cache:
                try:
                    self._get_composite_slice(t, z)
                except Exception:
                    pass

        with ThreadPoolExecutor(max_workers=_REMOTE_PRECOMPUTE_WORKERS) as pool:
            for _ in pool.map(_fetch_one, pairs):
                if cancel_event.is_set():
                    pool.shutdown(wait=False, cancel_futures=True)
                    return

    def _start_precompute(self, axis: str = "t") -> None:
        """Cancel any running precompute task and start a fresh one."""
        if getattr(self, "_precompute_event", None) is not None:
            self._precompute_event.set()

        self._cache_progress = 0.0
        event = threading.Event()
        self._precompute_event = event

        if self._full_array is not None:
            # In-RAM path: full T×Z tile precompute
            self._precompute_future = self._prefetch_executor.submit(
                self._precompute_all_composites, event
            )
        elif self._bioimage is not None:
            # Remote path: composite-only, one axis at a time
            self._precompute_future = self._prefetch_executor.submit(
                self._precompute_composites_remote, event, axis
            )

    def _prefetch_adjacent_slices(self) -> None:
        """Pre-fetch adjacent Z and T slices in background for smoother scrubbing.

        For remote zarr, extends look-ahead to ±3 along the active axis so that
        navigation can outpace the background precompute thread.
        For in-RAM datasets, ±1 on both axes is sufficient (precompute covers the rest).
        """
        if getattr(self, "_zarr_source", {}).get("mode"):
            return  # Viv owns rendering for zarr-URL images
        if self._bioimage is None:
            return

        t, z = self.current_t, self.current_z
        visible_channels = [i for i, ch in enumerate(self._channel_settings) if ch.get("visible", True)]

        # Wider look-ahead for remote zarr; ±1 suffices when data is in RAM
        is_remote = self._full_array is None
        axis = getattr(self, "_last_precompute_axis", "both")
        lookahead = 3 if is_remote else 1
        t_deltas = list(range(-lookahead, lookahead + 1)) if axis in ("t", "both") else [-1, 1]
        z_deltas = list(range(-lookahead, lookahead + 1)) if axis in ("z", "both") else [-1, 1]
        t_deltas = [d for d in t_deltas if d != 0]
        z_deltas = [d for d in z_deltas if d != 0]

        for delta in z_deltas:
            if 0 <= z + delta < self.dim_z:
                for c in visible_channels:
                    self._prefetch_executor.submit(self._prefetch_slice, t, c, z + delta)
                if not is_remote:
                    self._prefetch_executor.submit(self._prefetch_tiles_for_slice, t, z + delta)
        for delta in t_deltas:
            if 0 <= t + delta < self.dim_t:
                for c in visible_channels:
                    self._prefetch_executor.submit(self._prefetch_slice, t + delta, c, z)
                if not is_remote:
                    self._prefetch_executor.submit(self._prefetch_tiles_for_slice, t + delta, z)

    def _viewport_tiles_all_cached(self, t: int, z: int) -> bool:
        """Return True if every viewport tile for (t, z) is already in the Python tile cache."""
        vp = self._get_viewport_tile_ranges()
        if not vp:
            return False
        tx0, ty0, tx1, ty1 = vp
        res = self.current_resolution
        level_h, level_w = self._level_hw()
        n_tiles_x = (level_w + self._tile_size - 1) // self._tile_size
        n_tiles_y = (level_h + self._tile_size - 1) // self._tile_size
        for ty in range(max(0, ty0), min(n_tiles_y, ty1)):
            for tx in range(max(0, tx0), min(n_tiles_x, tx1)):
                if (t, z, tx, ty, res) not in self._tile_cache:
                    return False
        return True

    def _update_slice(self):
        """Update the displayed slice based on current T, Z positions and channel settings."""
        if getattr(self, "_zarr_source", {}).get("mode"):
            return  # Viv owns rendering for zarr-URL images
        if self._bioimage is None and self._full_array is None:
            return

        try:
            t, z = self.current_t, self.current_z
            use_tile_mode = self._use_tile_mode
            preview_mode = self._preview_mode

            if use_tile_mode:
                # Skip thumbnail update if all viewport tiles are already in Python cache.
                # JS tileCache was pre-populated by precompute, so renderCanvas() will draw
                # them immediately with no round-trip — no thumbnail flash needed.
                if self._viewport_tiles_all_cached(t, z):
                    return

                # Composite is cached; thumbnail is the only new data needed
                composite = self._get_composite_slice(t, z)
                if composite is not None:
                    self._image_array = np.mean(composite, axis=2).astype(np.uint8)
                    self.image_data = array_to_fast_png_base64(_thumbnail(composite))
                elif not preview_mode:
                    self.image_data = ""
            else:
                # Non-tile mode: compose channels manually for non-tile rendering path
                visible_channels, colors, mins, maxs, data_mins, data_maxs = [], [], [], [], [], []

                for i, ch_settings in enumerate(self._channel_settings):
                    if ch_settings.get("visible", True):
                        cache_key = (t, i, z)
                        if cache_key in self._slice_cache:
                            ch_data = self._slice_cache[cache_key]
                        elif preview_mode and self._full_array is None:
                            # Lazy image: reading the plane may be slow, so skip it
                            # while scrubbing. _on_preview_mode_change renders the
                            # final plane. In-RAM arrays are sliced directly instead.
                            self._prefetch_executor.submit(self._prefetch_slice, t, i, z)
                            continue
                        else:
                            ch_data = self._get_slice_cached(t, i, z)

                        visible_channels.append(ch_data)
                        colors.append(ch_settings.get("color", "#ffffff"))
                        mins.append(ch_settings.get("min", 0.0))
                        maxs.append(ch_settings.get("max", 1.0))
                        data_mins.append(ch_settings.get("data_min"))
                        data_maxs.append(ch_settings.get("data_max"))

                if not visible_channels:
                    if not preview_mode:
                        normalized = np.zeros(self._level_hw(), dtype=np.uint8)
                        self._image_array = normalized
                        self.image_data = array_to_base64(normalized)
                    return

                if len(visible_channels) == 1 and colors[0] == "#ffffff":
                    global_min = data_mins[0] if data_mins and data_mins[0] is not None else None
                    global_max = data_maxs[0] if data_maxs and data_maxs[0] is not None else None
                    # Constant image (min==max): skip explicit bounds so normalize_image falls
                    # back to the data's own range (preserves uint8 values as-is).
                    if global_min is not None and global_max is not None and global_min >= global_max:
                        global_min = global_max = None
                    normalized = normalize_image(visible_channels[0], global_min, global_max)
                    vmin, vmax = mins[0], maxs[0]
                    if vmin > 0 or vmax < 1:
                        normalized = normalized.astype(np.float64) / 255.0
                        normalized = np.clip((normalized - vmin) / (vmax - vmin + 1e-10), 0, 1)
                        normalized = (normalized * 255).astype(np.uint8)
                    self._image_array = normalized
                    self.image_data = array_to_base64(normalized)
                else:
                    composite = composite_channels(visible_channels, colors, mins, maxs, data_mins, data_maxs)
                    self._image_array = np.mean(composite, axis=2).astype(np.uint8)
                    self.image_data = array_to_base64(composite)

            # Pre-fetch adjacent slices only if background precompute hasn't covered them yet
            if not preview_mode and getattr(self, "_cache_progress", 0.0) < 1.0:
                self._prefetch_adjacent_slices()

        except Exception as e:
            logger.warning("Error updating slice: %s", e)

    def _on_preview_mode_change(self, change):
        """Render the current plane when a slider scrub ends.

        The slider's last message sets ``_preview_mode=False`` with an index
        that is already current, so no dimension-change event fires. Without
        this, a plane skipped during the scrub would never be drawn.
        """
        if change.get("old") and not change.get("new"):
            self._update_slice()

    def _on_dimension_change(self, change):
        """Observer callback when T or Z dimension changes."""
        self._update_slice()
        # For remote zarr: restart precompute when the active axis changes
        if self._full_array is None and self._bioimage is not None:
            axis = "t" if change.get("name") == "current_t" else "z"
            if getattr(self, "_last_precompute_axis", None) != axis:
                self._last_precompute_axis = axis
                self._start_precompute(axis=axis)

    def _update_numpy_image(self):
        """Re-render a numpy array image using current channel settings (LUT/contrast)."""
        raw = getattr(self, "_raw_numpy_array", None)
        if raw is None:
            return
        settings = self._channel_settings
        if not settings:
            return
        ch = settings[0]
        color = ch.get("color", "#ffffff")
        vmin = ch.get("min", 0.0)
        vmax = ch.get("max", 1.0)
        data_min = ch.get("data_min")
        data_max = ch.get("data_max")

        composite = composite_channels(
            [raw], [color], [vmin], [vmax],
            [data_min], [data_max],
        )
        self._image_array = np.mean(composite, axis=2).astype(np.uint8)
        self.image_data = array_to_base64(composite)

    def set_channel(
        self,
        index: int,
        *,
        name: str | None = None,
        color: str | None = None,
        visible: bool | None = None,
        contrast_limits: tuple[float, float] | None = None,
    ) -> None:
        """Change one channel's display settings.

        Args:
            index: Channel index (0-based).
            name: Label shown in the layers panel.
            color: Hex colour, e.g. ``"#00ff00"``.
            visible: Show or hide the channel.
            contrast_limits: ``(low, high)`` in data values (the image's own
                intensities, like napari's ``contrast_limits``). Values outside
                the channel's data range are clipped to it.
        """
        settings = [dict(c) for c in self._channel_settings]
        if not 0 <= index < len(settings):
            raise IndexError(f"channel {index} out of range: the image has {len(settings)} channels")
        ch = settings[index]
        if name is not None:
            ch["name"] = str(name)
        if color is not None:
            ch["color"] = color
        if visible is not None:
            ch["visible"] = bool(visible)
        if contrast_limits is not None:
            low, high = (float(v) for v in contrast_limits)
            if high <= low:
                raise ValueError(f"contrast_limits must be (low, high) with low < high, got {contrast_limits}")
            data_min = float(ch.get("data_min", 0.0))
            data_max = float(ch.get("data_max", 1.0))
            span = data_max - data_min
            if span > 0:
                ch["min"] = min(max((low - data_min) / span, 0.0), 1.0)
                ch["max"] = min(max((high - data_min) / span, 0.0), 1.0)
        self._channel_settings = settings

    @property
    def channels_df(self):
        """Channel display settings, one row per channel.

        Columns: index, name, color, visible, contrast_min, contrast_max
        (data values), data_min, data_max.
        """
        import pandas as pd

        rows = []
        for i, ch in enumerate(self._channel_settings):
            data_min = float(ch.get("data_min", 0.0))
            data_max = float(ch.get("data_max", 1.0))
            span = data_max - data_min
            rows.append({
                "index": i,
                "name": ch.get("name", f"Channel {i}"),
                "color": ch.get("color", "#ffffff"),
                "visible": bool(ch.get("visible", True)),
                "contrast_min": data_min + float(ch.get("min", 0.0)) * span,
                "contrast_max": data_min + float(ch.get("max", 1.0)) * span,
                "data_min": data_min,
                "data_max": data_max,
            })
        return pd.DataFrame(rows, columns=["index", "name", "color", "visible", "contrast_min",
                                           "contrast_max", "data_min", "data_max"])

    def _compute_auto_contrast(self, ch_idx: int, t: int | None = None, z: int | None = None) -> dict:
        """Return normalized {min, max} for ch_idx using p2/p98 of the given slice."""
        t = t if t is not None else self.current_t
        z = z if z is not None else self.current_z
        if not self._has_pixels():
            return {"min": 0.0, "max": 1.0}
        try:
            ch_data = self._get_slice_cached(t, ch_idx, z)
        except IndexError:      # a request for a plane the image no longer has
            return {}
        p2, p98 = np.percentile(ch_data, [0.35, 99.65])
        ch_settings = self._channel_settings[ch_idx]
        data_min = ch_settings.get("data_min", float(ch_data.min()))
        data_max = ch_settings.get("data_max", float(ch_data.max()))
        span = data_max - data_min
        if span > 0:
            norm_min = max(0.0, (float(p2) - data_min) / span)
            norm_max = min(1.0, (float(p98) - data_min) / span)
        else:
            norm_min, norm_max = 0.0, 1.0
        return {"min": norm_min, "max": norm_max}

    def auto_contrast(self, channel: int | None = None) -> None:
        """Set display range to p2/p98 percentile for one or all channels."""
        channels = range(len(self._channel_settings)) if channel is None else [channel]
        new_settings = list(self._channel_settings)
        for ch_idx in channels:
            result = self._compute_auto_contrast(ch_idx)
            new_settings[ch_idx] = {**new_settings[ch_idx], **result}
        self._channel_settings = new_settings

    def _on_auto_contrast_request(self, change):
        """Handle auto-contrast button click from JS by directly updating _channel_settings."""
        request = change.get("new")
        if not request:
            return
        t = request.get("t", self.current_t)
        z = request.get("z", self.current_z)
        channel = request.get("channel", -1)
        channels = range(len(self._channel_settings)) if channel == -1 else [channel]
        new_settings = list(self._channel_settings)
        for ch_idx in channels:
            if not 0 <= ch_idx < len(new_settings):
                continue
            result = self._compute_auto_contrast(ch_idx, t, z)
            new_settings[ch_idx] = {**new_settings[ch_idx], **result}
        self._channel_settings = new_settings

    def _on_histogram_request(self, change):
        """Compute intensity histogram for requested channel(s)."""
        request = change.get("new")
        if not request:
            return

        t = request.get("t", self.current_t)
        z = request.get("z", self.current_z)
        channel = request.get("channel", -1)
        timestamp = request.get("timestamp")

        def compute_histogram(ch_idx):
            if not self._has_pixels():
                return [0] * 256
            try:
                ch_data = self._get_slice_cached(t, ch_idx, z)
                ch_settings = self._channel_settings[ch_idx]
            except IndexError:      # a request for a plane the image no longer has
                return [0] * 256
            data_min = ch_settings.get("data_min", float(ch_data.min()))
            data_max = ch_settings.get("data_max", float(ch_data.max()))
            counts, _ = np.histogram(ch_data.ravel(), bins=256, range=(data_min, data_max))
            return counts.tolist()

        if channel == -1:
            histograms = {}
            for i in range(len(self._channel_settings)):
                histograms[str(i)] = compute_histogram(i)
            self._histogram_data = {"channel": -1, "histograms": histograms, "timestamp": timestamp}
        else:
            counts = compute_histogram(channel)
            self._histogram_data = {"channel": channel, "counts": counts, "timestamp": timestamp}

    def _on_channel_settings_change(self, change):
        """Observer callback when channel settings change."""
        if getattr(self, "_zarr_source", {}).get("mode"):
            return  # Viv owns rendering for zarr-backed images
        if getattr(self, "_precompute_event", None) is not None:
            self._precompute_event.set()
        self._tile_cache.clear()
        composite_cache = getattr(self, "_composite_cache", None)
        if isinstance(composite_cache, dict):
            composite_cache.clear()
        if self._use_tile_mode:
            self._start_precompute()
        else:
            self._update_slice()

    def _clear_caches(self, clear_full_array: bool = True):
        """Clear all caches. Pass clear_full_array=False to preserve the eager-loaded array."""
        self._slice_cache.clear()
        self._tile_cache.clear()
        composite_cache = getattr(self, "_composite_cache", None)
        if isinstance(composite_cache, dict):
            composite_cache.clear()
        if clear_full_array:
            self._full_array = None
        # Reset materialised synthetic pyramid levels (but keep level 0 = _full_array)
        pyramid = getattr(self, "_pyramid", None)
        if pyramid is not None and len(pyramid) > 1:
            pyramid[1:] = [None] * (len(pyramid) - 1)

    def _on_viewport_change(self, change):
        """Restart precompute when the user pans or zooms to a new viewport."""
        self._start_precompute()

    def _on_jpeg_toggle(self, change):
        """Clear tile cache and restart precompute when JPEG mode is toggled."""
        self._tile_cache.clear()
        self._update_slice()
        self._start_precompute()

    def _level_hw(self) -> tuple[int, int]:
        """(height, width) of the displayed resolution level, in its own pixels.

        ``width`` / ``height`` always stay at level 0: annotations, masks and
        the frontend's coordinate system are full-resolution pixels. Only the
        tile grid and the pixel data come from the current level.
        """
        shape = getattr(self, "_level_shape", None)
        if shape and len(shape) >= 2:
            return int(shape[0]), int(shape[1])
        return int(self.height), int(self.width)

    def _on_resolution_change(self, change):
        """Observer callback when resolution level changes."""
        level = change.get("new", 0)

        # Synthetic pyramid branch (flat TIFF/CZI/etc that have no native resolution levels)
        pyramid = getattr(self, "_pyramid", None)
        pyramid_has_native = getattr(self, "_pyramid_has_native", False)
        if pyramid is not None and not pyramid_has_native:
            if level == 0 and not getattr(self, "_level_shape", None):
                return  # already at level 0 (e.g. reset by set_image)
            try:
                arr = self._get_pyramid_level(level)
                self._clear_caches(clear_full_array=False)  # keep _full_array = level 0
                self._level_shape = [] if level == 0 else [int(arr.shape[3]), int(arr.shape[4]), int(level)]
                bytes_per_composite = arr.shape[3] * arr.shape[4] * 3
                max_by_memory = (512 * 1024 * 1024) // max(bytes_per_composite, 1)
                self._composite_cache_max_size = max(64, min(self.dim_t * self.dim_z, max_by_memory, 1024))
                self._update_slice()
                self._start_precompute()
            except Exception as e:
                logger.warning("Error changing synthetic resolution level: %s", e)
                self.current_resolution = change.get("old", 0)
            return

        if self._bioimage is None or not hasattr(self._bioimage, "set_resolution_level"):
            return

        if getattr(self._bioimage, "current_resolution_level", None) == level:
            return  # already there (e.g. reset to 0 by set_image)

        try:
            self._bioimage.set_resolution_level(level)
            self._clear_caches()
            level_h, level_w = int(self._bioimage.dims.Y), int(self._bioimage.dims.X)
            self._level_shape = [] if level == 0 else [level_h, level_w, int(level)]
            bytes_per_composite = level_h * level_w * 3
            max_by_memory = (512 * 1024 * 1024) // max(bytes_per_composite, 1)
            self._composite_cache_max_size = max(64, min(self.dim_t * self.dim_z, max_by_memory, 1024))
            self._update_slice()
        except Exception as e:
            logger.warning("Error changing resolution level: %s", e)
            self.current_resolution = change.get("old", 0)

    def _on_scene_change(self, change):
        """Observer callback when scene changes."""
        new_scene = change.get("new", "")
        old_scene = change.get("old", "")
        bridged = getattr(self, "_bridge_bioimage", None)
        if bridged is not None:
            if new_scene and new_scene != getattr(bridged, "current_scene", new_scene):
                bridged.set_scene(new_scene)
                self._set_bioimage_bridge(bridged)
            return
        # Skip if no actual scene change or during initial setup (old was empty)
        if self._bioimage is None or not new_scene or new_scene == old_scene or not old_scene:
            return
        if not hasattr(self._bioimage, "set_scene"):
            return

        try:
            self._bioimage.set_scene(new_scene)
            self._clear_caches()
            self._level_shape = []
            if self.current_resolution != 0:
                with self.hold_trait_notifications():
                    self.current_resolution = 0
            self.dim_t = self._bioimage.dims.T
            self.dim_c = self._bioimage.dims.C
            self.dim_z = self._bioimage.dims.Z
            self.height = self._bioimage.dims.Y
            self.width = self._bioimage.dims.X
            bytes_per_composite = self.height * self.width * 3
            max_by_memory = (512 * 1024 * 1024) // max(bytes_per_composite, 1)
            self._composite_cache_max_size = max(64, min(self.dim_t * self.dim_z, max_by_memory, 1024))
            self.current_t = 0
            self.current_c = 0
            self.current_z = 0
            self._update_slice()
        except Exception as e:
            logger.warning("Error changing scene: %s", e)
