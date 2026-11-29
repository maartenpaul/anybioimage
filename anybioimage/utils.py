"""Utility functions and constants for anybioimage."""

import base64
from io import BytesIO

import numpy as np
from PIL import Image

# Default colors for mask layers
MASK_COLORS = [
    "#ff6b6b", "#4ecdc4", "#45b7d1", "#96ceb4", "#ffeaa7",
    "#dfe6e9", "#fd79a8", "#a29bfe", "#6c5ce7", "#00b894"
]

# Default colors for channels (common microscopy LUTs)
CHANNEL_COLORS = [
    "#00ff00",  # Green (GFP)
    "#ff0000",  # Red (RFP/mCherry)
    "#0000ff",  # Blue (DAPI)
    "#ff00ff",  # Magenta
    "#00ffff",  # Cyan
    "#ffff00",  # Yellow
    "#ff8000",  # Orange
    "#ffffff",  # White/Gray
]


def hex_to_rgb(hex_color: str) -> tuple[int, int, int]:
    """Convert hex color to RGB tuple (0-255).

    Args:
        hex_color: Hex color string (e.g., "#ff0000" or "ff0000")

    Returns:
        Tuple of (R, G, B) values in range 0-255
    """
    hex_color = hex_color.lstrip("#")
    return tuple(int(hex_color[i:i+2], 16) for i in (0, 2, 4))


def normalize_image(
    data: np.ndarray,
    global_min: float | None = None,
    global_max: float | None = None,
) -> np.ndarray:
    """Normalize image data to uint8 range.

    Args:
        data: Input array to normalize
        global_min: Optional global minimum value for consistent normalization
        global_max: Optional global maximum value for consistent normalization

    Returns:
        Normalized uint8 array
    """
    if data.dtype == np.uint8 and global_min is None and global_max is None:
        return data
    data = data.astype(np.float64)
    if global_min is not None and global_max is not None:
        data_min, data_max = global_min, global_max
    else:
        data_min, data_max = data.min(), data.max()
    if data_max > data_min:
        data = (data - data_min) / (data_max - data_min) * 255
    else:
        data = np.zeros_like(data)
    return np.clip(data, 0, 255).astype(np.uint8)


def array_to_base64(data: np.ndarray) -> str:
    """Convert numpy array to base64 encoded PNG.

    Args:
        data: Input array (2D grayscale, 3D RGB, or 3D RGBA)

    Returns:
        Base64 encoded PNG string (no data URI prefix).

    Raises:
        ValueError: If array shape is not supported
    """
    if data.ndim == 2:
        img = Image.fromarray(data, mode="L")
    elif data.ndim == 3 and data.shape[2] == 3:
        img = Image.fromarray(data, mode="RGB")
    elif data.ndim == 3 and data.shape[2] == 4:
        img = Image.fromarray(data, mode="RGBA")
    else:
        raise ValueError(f"Unsupported array shape: {data.shape}")

    buffer = BytesIO()
    img.save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("utf-8")


def array_to_fast_png_base64(data: np.ndarray) -> str:
    """Convert numpy array to base64 encoded PNG using fast (low) compression.

    Uses compress_level=1 instead of PIL's default of 6 — 5× faster with only
    ~20% larger output. Suitable for thumbnails sent frequently during navigation.

    Args:
        data: Input array (2D grayscale, 3D RGB, or 3D RGBA)

    Returns:
        Base64 encoded PNG string (no data URI prefix).
    """
    if data.ndim == 2:
        img = Image.fromarray(data, mode="L")
    elif data.ndim == 3 and data.shape[2] == 3:
        img = Image.fromarray(data, mode="RGB")
    elif data.ndim == 3 and data.shape[2] == 4:
        img = Image.fromarray(data, mode="RGBA")
    else:
        raise ValueError(f"Unsupported array shape: {data.shape}")

    buffer = BytesIO()
    img.save(buffer, format="PNG", compress_level=1)
    return base64.b64encode(buffer.getvalue()).decode("utf-8")


_LABEL_LUT_MAX = 1 << 22      # direct colour table up to ~4 M label values (16 MB)
_LABEL_HASH = 2654435761


def _color_labels(labels: np.ndarray) -> np.ndarray:
    """RGBA picture of ``labels``: one fixed colour per label value, 0 transparent.

    One table lookup per pixel, so the cost does not grow with the number of
    labels (the previous per-label loop took ~0.7 s for 40 labels at 3 MP).
    """
    lo, hi = (int(labels.min()), int(labels.max())) if labels.size else (0, 0)
    if lo >= 0 and hi < _LABEL_LUT_MAX:
        seed = np.arange(hi + 1, dtype=np.uint64) * np.uint64(_LABEL_HASH)
        lut = np.empty((hi + 1, 4), dtype=np.uint8)
        lut[:, 0] = (seed >> np.uint64(16)) & np.uint64(0xFF)
        lut[:, 1] = (seed >> np.uint64(8)) & np.uint64(0xFF)
        lut[:, 2] = seed & np.uint64(0xFF)
        lut[:, 3] = 255
        lut[0] = 0
        return lut[labels]
    # Negative or very large label values: colour the distinct values one by one.
    values, inverse = np.unique(labels, return_inverse=True)
    lut = np.zeros((len(values), 4), dtype=np.uint8)
    for i, value in enumerate(values.tolist()):
        if value == 0:
            continue
        seed = int(value) * _LABEL_HASH
        lut[i] = ((seed >> 16) & 0xFF, (seed >> 8) & 0xFF, seed & 0xFF, 255)
    return lut[inverse.reshape(labels.shape)]


def _neighbours(a: np.ndarray, fill) -> list[np.ndarray]:
    """``a`` and its four edge neighbours; outside the image counts as ``fill``."""
    p = np.pad(a, 1, mode="constant", constant_values=fill)
    return [a, p[:-2, 1:-1], p[2:, 1:-1], p[1:-1, :-2], p[1:-1, 2:]]


def _contour_labels(labels: np.ndarray, width: int) -> np.ndarray:
    """Label image holding only outlines: the outermost pixel ring of every
    object plus ``width`` pixels around it; everything else 0."""
    around = _neighbours(labels, 0)
    differs = np.zeros(labels.shape, dtype=bool)
    for nb in around[1:]:
        differs |= nb != labels
    out = np.where((labels != 0) & differs, labels, 0).astype(labels.dtype, copy=False)

    # Grow outward into background. Where two objects reach the same pixel the
    # larger label value wins, as with the old ascending per-label loop.
    signed = np.issubdtype(labels.dtype, np.signedinteger)
    none = np.iinfo(labels.dtype).min if signed else 0
    grown = labels
    for _ in range(max(int(width), 0)):
        source = np.where(grown == 0, none, grown) if signed else grown
        best = np.maximum.reduce(_neighbours(source, none)[1:])
        reached = (grown == 0) & (best != none)
        if not reached.any():
            break
        grown = np.where(reached, best, grown)
        out = np.where(reached, best, out)
    return out


def labels_to_rgba(
    labels: np.ndarray, contours_only: bool = False, contour_width: int = 1
) -> np.ndarray:
    """Convert label array to RGBA with unique colors per label.

    Args:
        labels: 2D array of integer labels (0 is background)
        contours_only: If True, only draw contours instead of filled regions
        contour_width: Width of contours in pixels (only used if contours_only=True)

    Returns:
        RGBA image as uint8 array (H, W, 4)
    """
    labels = np.asarray(labels)
    if labels.ndim > 2:
        labels = labels.reshape(labels.shape[:2])
    if labels.dtype == bool:
        labels = labels.astype(np.uint8)
    elif not np.issubdtype(labels.dtype, np.integer):
        labels = labels.astype(np.int64)
    if contours_only:
        labels = _contour_labels(labels, contour_width)
    return _color_labels(labels)


def composite_channels(
    channels: list[np.ndarray],
    colors: list[str],
    mins: list[float],
    maxs: list[float],
    data_mins: list[float] | None = None,
    data_maxs: list[float] | None = None,
) -> np.ndarray:
    """Composite multiple channels into an RGB image.

    Uses prebuilt LUTs for fast pixel mapping — avoids per-pixel float arithmetic.

    Args:
        channels: List of 2D arrays (one per channel)
        colors: List of hex colors for each channel
        mins: List of min values (0-1) for contrast
        maxs: List of max values (0-1) for contrast
        data_mins: List of global min values for each channel (for consistent normalization)
        data_maxs: List of global max values for each channel (for consistent normalization)

    Returns:
        RGB image as uint8 array (H, W, 3)
    """
    if not channels:
        return np.zeros((1, 1, 3), dtype=np.uint8)

    height, width = channels[0].shape
    if height == 0 or width == 0:
        return np.zeros((1, 1, 3), dtype=np.uint8)

    n_channels = len(channels)

    # Single-channel fast path: skip accumulator, write directly to uint8 output
    if n_channels == 1:
        ch_data, color, vmin, vmax = channels[0], colors[0], mins[0], maxs[0]
        ch_min = data_mins[0] if (data_mins and data_mins[0] is not None) else float(ch_data.min())
        ch_max = data_maxs[0] if (data_maxs and data_maxs[0] is not None) else float(ch_data.max())
        r, g, b = hex_to_rgb(color)
        result = np.zeros((height, width, 3), dtype=np.uint8)
        if np.issubdtype(ch_data.dtype, np.integer) and ch_data.dtype.itemsize <= 2:
            n = 65536 if ch_data.dtype.itemsize == 2 else 256
            indices = np.arange(n, dtype=np.float32)
            span = ch_max - ch_min
            norm = (indices - ch_min) / span if span > 0 else np.zeros(n, dtype=np.float32)
            norm = np.clip((norm - vmin) / (vmax - vmin + 1e-10), 0, 1)
            idx = ch_data.byteswap(inplace=False).view(ch_data.dtype.newbyteorder("=")) if not ch_data.dtype.isnative else ch_data
            if r:
                result[:, :, 0] = (norm * r).astype(np.uint8)[idx]
            if g:
                result[:, :, 1] = (norm * g).astype(np.uint8)[idx]
            if b:
                result[:, :, 2] = (norm * b).astype(np.uint8)[idx]
        else:
            ch_float = ch_data.astype(np.float32)
            span = ch_max - ch_min
            ch_norm = np.clip((ch_float - ch_min) / span if span > 0 else np.zeros_like(ch_float), 0, 1)
            ch_norm = np.clip((ch_norm - vmin) / (vmax - vmin + 1e-10), 0, 1)
            if r:
                result[:, :, 0] = np.clip(ch_norm * r, 0, 255).astype(np.uint8)
            if g:
                result[:, :, 1] = np.clip(ch_norm * g, 0, 255).astype(np.uint8)
            if b:
                result[:, :, 2] = np.clip(ch_norm * b, 0, 255).astype(np.uint8)
        return result

    # Multi-channel path: uint16 accumulator to handle additive blending without overflow
    composite = np.zeros((height, width, 3), dtype=np.uint16)

    for i, (ch_data, color, vmin, vmax) in enumerate(zip(channels, colors, mins, maxs)):
        if ch_data.size == 0:
            continue

        ch_min = data_mins[i] if (data_mins and i < len(data_mins) and data_mins[i] is not None) else float(ch_data.min())
        ch_max = data_maxs[i] if (data_maxs and i < len(data_maxs) and data_maxs[i] is not None) else float(ch_data.max())

        r, g, b = hex_to_rgb(color)

        if np.issubdtype(ch_data.dtype, np.integer) and ch_data.dtype.itemsize <= 2:
            n = 65536 if ch_data.dtype.itemsize == 2 else 256
            indices = np.arange(n, dtype=np.float32)
            span = ch_max - ch_min
            norm = (indices - ch_min) / span if span > 0 else np.zeros(n, dtype=np.float32)
            norm = np.clip((norm - vmin) / (vmax - vmin + 1e-10), 0, 1)
            idx = ch_data.byteswap(inplace=False).view(ch_data.dtype.newbyteorder("=")) if not ch_data.dtype.isnative else ch_data
            if r:
                composite[:, :, 0] += (norm * r).astype(np.uint8)[idx]
            if g:
                composite[:, :, 1] += (norm * g).astype(np.uint8)[idx]
            if b:
                composite[:, :, 2] += (norm * b).astype(np.uint8)[idx]
        else:
            ch_float = ch_data.astype(np.float32)
            span = ch_max - ch_min
            ch_norm = (ch_float - ch_min) / span if span > 0 else np.zeros_like(ch_float)
            ch_norm = np.clip((ch_norm - vmin) / (vmax - vmin + 1e-10), 0, 1)
            if r:
                composite[:, :, 0] += (ch_norm * r).astype(np.uint16)
            if g:
                composite[:, :, 1] += (ch_norm * g).astype(np.uint16)
            if b:
                composite[:, :, 2] += (ch_norm * b).astype(np.uint16)

    return np.clip(composite, 0, 255).astype(np.uint8)
