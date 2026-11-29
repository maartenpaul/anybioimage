# Stepping benchmark

Measures how long a T/Z step takes from moving the slider to the last change of the canvas,
in a real browser against a running marimo server.

```bash
# 1. Start the notebook (viv backend, 6T x 2C x 4Z x 2048x2048 uint16 by default).
#    ABI_BACKEND, ABI_SHAPE, ABI_DTYPE, ABI_PATH and ABI_LOG are described in nb_viewer.py.
marimo run tools/perf/nb_viewer.py --headless --port 2771 --no-token

# 2. Open a browser session called "perf" (sessions belong to the directory you start them in).
npx @playwright/cli -s=perf open about:blank --browser=chromium

# 3. Run and summarise. Arguments: name, URL, number of T, number of Z, output directory.
tools/perf/run.sh viv-ref http://localhost:2771 6 4 /tmp/anybioimage-perf
```

What the summary lines mean:

- **step first pass**: every T, then every Z, visited one step at a time for the first time.
  Neighbour prefetch counts; this is what stepping feels like.
- **revisit**: the same steps again.
- **jump**: to planes nothing has fetched or prefetched (needs T >= 6 and Z >= 4).
- **step zoomed**: T steps after zooming in.
- **frame gap**: the longest pause between two animation frames, i.e. a page freeze.
- **no-change**: steps after which the canvas never changed (a stuck plane).
- **scrub**: 20 slider moves 30 ms apart; "landed correct" compares the final picture with a
  slow step to the same plane.

`lib.js` holds the in-page helpers (canvas hash, slider control), `perf.js` the scenario,
`summ.py` the summary. Screenshots go to `/tmp/anybioimage-screenshots/`. Restart the marimo
server after changing Python code: the server process keeps modules loaded.
