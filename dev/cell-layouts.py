"""Writes src/lib/cellLayouts.js: a few of the layouts prep deals (prep/swell_prep/cells.py), for the songs it never saw.
   python3 dev/cell-layouts.py > src/lib/cellLayouts.js"""
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "prep"))
from swell_prep import cells  # noqa: E402

FULL = [.52, .5, .5, .36, 0, 0, 0]


def push(l, o):
    small = [max(.09, 1.8 * a) if o else .10 for a in l["share"][cells.SMALL]]
    return [cells.lift(l, k, 1, full, o) if k in cells.MOVED and full else 0 for k, full in enumerate(FULL + small)]


print("""// Layouts for lib/cellsLive.js, dealt by prep/swell_prep/cells.py, which says what a good one is. Made by dev/cell-layouts.py. For each cell:
//   at      its place
//   rest    its size, its light, and how hard a full hit pushes it: in a quiet part, then in a loud one
//   slits   for the first five, the four cuts that come into it, see ui/cells.js
export const LAYOUTS = [""")
found = [l for seed in range(12) for l in cells.layouts(seed)[:3] if (l["quiet"] == l["at"]).all() and (l["slits"][::4, 2] < 99).all() and min(l["share"][:4]) > .04]
for l in found[:4]:
    dim = np.minimum(l["lights"][0], [4, 3, 3, 1, 1, 0, 2, 3, 3, 3, 3, 3])
    rows = lambda v, digits=3: json.dumps(np.round(v, digits).tolist(), separators=(", ", ": "))
    print("    {")
    print(f"        at: {rows(l['at'])},")
    print(f"        rest: {rows(np.stack([l['small'], cells.STEPS[dim], push(l, 0), l['size'], cells.STEPS[l['lights'][0]], push(l, 1)], 1))},")
    print(f"        slits: {rows(l['slits'], 2)},")
    print("    },")
print("];")
