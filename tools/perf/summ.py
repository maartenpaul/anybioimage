"""Summarise a perf.js result file: python summ.py res_NAME.txt [...]"""
import json
import statistics as st
import sys


def med(xs):
    xs = [x for x in xs if x is not None]
    return round(st.median(xs)) if xs else None


for path in sys.argv[1:]:
    txt = open(path).read()
    try:
        d = json.JSONDecoder().raw_decode(txt[txt.index("{"):])[0]
    except ValueError:
        print(path, "no result:", txt[:400])
        continue
    print(f"== {d['name']}  first pixels {d['firstPixelsMs']} ms  canvas {d['initial']['cv']['id'] or d['initial']['cv']['cls']}")
    groups = {"step first pass": ["T_cold", "Z_cold"], "revisit": ["T_warm", "Z_warm"], "jump": ["jump"],
              "step zoomed": ["T_zoomed"]}
    for label, keys in groups.items():
        rows = [r for k in keys for r in d.get(k, [])]
        if not rows:
            continue
        last = [r["last"] for r in rows]
        print(f"  {label:16s} n={len(rows):2d} median {med(last)} max {max(x for x in last if x is not None)} ms"
              f"  frame gap max {max(r['maxGap'] for r in rows)} ms  no-change {sum(r['changes'] == 0 for r in rows)}"
              f"  all {last}")
    for k in ("scrubT", "scrubZ"):
        if k in d:
            print(f"  {k}: landed correct {d[k]['landedCorrect']}, settle {d[k]['settleAfterLastSet']} ms")
    if "play" in d:
        print(f"  play: {d['play']['fps']} fps, {d['play']['distinctHashes']} distinct frames")
    print("  console:", [c for c in d.get("console", []) if "ReadPixels" not in c])
