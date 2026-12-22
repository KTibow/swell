"""Numbers over time, small enough for a sidecar. It doesn't matter what they are or how they came about: {name: array of count x numbers x
frames} goes in, and src/lib/tracks.js gives the shell every one of them at any time in the song.

A track is stored in steps of 1/2047 of its largest value. What's written is how much each number's change changes from frame to frame, which
is close to nothing for anything that moves smoothly and nothing at all for what stands still, and zlib takes care of the rest.
"""
import base64
import zlib

import numpy as np

STEPS = 2047


def pack(tracks, hz=60, past={}):
    """past: {name: n} for what's wanted at n frames at once, now and the n - 1 before."""
    of, rows = {}, []
    for name, v in tracks.items():
        step = float(f"{max(float(np.abs(v).max()), 1e-6) / STEPS:.6g}")
        of[name] = [*v.shape[:2], step, *([past[name]] if name in past else [])]
        rows.append(np.rint(v / step).astype(np.int32).reshape(-1, v.shape[-1]))
    q = np.concatenate(rows)
    change = np.diff(q, n=2, axis=1, prepend=np.zeros((len(q), 2), np.int32)).astype(np.int16)
    whole = ((change << 1) ^ (change >> 15)).astype("<u2")          # small numbers of either sign become small ones without
    data = whole.view(np.uint8).reshape(-1, 2).T.tobytes()          # every low byte, then every high one
    return {"hz": hz, "frames": rows[0].shape[1], "of": of, "data": base64.b64encode(zlib.compress(data, 9)).decode()}
