"""Perf notebook: a synthetic TCZYX array in one viewer.

Configure with environment variables:
  ABI_BACKEND  viv | canvas2d      (default viv)
  ABI_SHAPE    T,C,Z,Y,X           (default 6,2,4,2048,2048)
  ABI_DTYPE    numpy dtype name    (default uint16)
  ABI_LOG      file to append one line per chunk request message to
  ABI_PATH     image path instead of a synthetic array (opened with bioio unless it is a .zarr)
"""
import marimo

app = marimo.App(width="medium")


@app.cell
def _():
    import os

    import marimo as mo
    import numpy as np

    from anybioimage import BioImageViewer
    return BioImageViewer, mo, np, os


@app.cell
def _(BioImageViewer, mo, np, os):
    viewer = BioImageViewer(render_backend=os.environ.get("ABI_BACKEND", "viv"))
    _path = os.environ.get("ABI_PATH")
    if _path:
        if _path.rstrip("/").endswith(".zarr"):
            viewer.set_image(_path)
        else:
            from bioio import BioImage
            viewer.set_image(BioImage(_path))
    else:
        T, C, Z, H, W = (int(v) for v in os.environ.get("ABI_SHAPE", "6,2,4,2048,2048").split(","))
        dtype = np.dtype(os.environ.get("ABI_DTYPE", "uint16"))
        hi = 255 if dtype == np.uint8 else 3000
        rng = np.random.default_rng(0)
        data = rng.integers(hi // 30, hi // 10, (T, C, Z, H, W)).astype(dtype)
        # A bright block that moves with T and Z, so every plane is different.
        bw, bh = W // 7, H // 7
        for t in range(T):
            x0 = (W // 20 + t * bw) % (W - bw)
            for z in range(Z):
                y0 = (H // 12 + z * bh) % (H - bh)
                data[t, 0, z, y0:y0 + bh, x0:x0 + bw] = hi
                if C > 1:
                    data[t, 1, z, H - bh:H - bh // 2, x0:x0 + bw] = hi * 5 // 6
        viewer.set_image(data)
    _log = os.environ.get("ABI_LOG")
    if _log:
        import time

        def _trace(_w, content, _b):
            if isinstance(content, dict) and content.get("kind") in ("chunk", "chunks"):
                with open(_log, "a") as f:
                    f.write(f"{time.time():.3f} {content.get('kind')} seq={content.get('seq')} "
                            f"prio={content.get('priority')} n={len(content.get('tiles', [1]))}\n")

        viewer.on_msg(_trace)
    widget = mo.ui.anywidget(viewer)
    widget
    return


if __name__ == "__main__":
    app.run()
