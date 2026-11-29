#!/usr/bin/env bash
# Run the stepping benchmark against a marimo server showing tools/perf/nb_viewer.py.
#   tools/perf/run.sh NAME URL T Z [OUT_DIR]
# Needs a playwright-cli session called "perf":  npx @playwright/cli -s=perf open about:blank --browser=chromium
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
name="$1"; url="$2"; T="$3"; Z="$4"; out="${5:-/tmp/anybioimage-perf}"
mkdir -p "$out" /tmp/anybioimage-screenshots
jumps="[]"
if [ "$T" -ge 6 ] && [ "$Z" -ge 4 ]; then jumps="[[3,3],[4,2],[5,3],[2,2]]"; fi
cfg="{\"name\":\"$name\",\"url\":\"$url\",\"lib\":\"$here/lib.js\",\"T\":$T,\"Z\":$Z,\"zIdx\":$([ "$T" -gt 1 ] && echo 1 || echo 0),\"stable\":300,\"noChange\":8000,\"max\":15000,\"zoomSteps\":2,\"jumps\":$jumps}"
python3 - "$here/perf.js" "$out/run_$name.js" "$cfg" <<'PY'
import sys
src, dst, cfg = sys.argv[1:]
open(dst, "w").write(open(src).read().replace("__CFG__", cfg))
PY
npx --yes @playwright/cli@latest -s=perf run-code --filename="$out/run_$name.js" > "$out/res_$name.txt" 2>&1
python3 "$here/summ.py" "$out/res_$name.txt"
