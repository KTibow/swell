"""The lead of an instrumental, note by note: when, how long, how high, how loud, how sure. A note is a pitch whose harmonics stand out of
everything else long enough to pay for starting it; when nothing does, there is no lead. Starts, ends and gates come from the level of that
note's own harmonics."""
import numpy as np

from .filters import RATE, maximum, median, ranked, spectra, uniform

HOP = 441                                       # 100 Hz
Q = 84
PITCHES = 185. * 2 ** (np.arange(Q) / 24)       # quarter tones from F#3 up, three and a half octaves
OFF, START = 1.3, 4.5                           # what a note has to stand out by, and what starting one costs
STEP = 110 / RATE


def _across(filtered, x, size):
    return filtered(x.T, size).T


def _standing_out(m):
    """How far every pitch stands out, 100 times a second: above the rest of its own frame, and not as another note's overtone. Also the best
    of it and its neighbours, and how it was before anything was taken off."""
    size = 4096
    P = np.concatenate(list(spectra(m, HOP, size, 1200)))
    P *= np.sqrt(np.arange(1200) / 100).astype(np.float32)
    rest = np.percentile(P[::2, 8:700], 75, axis=1).repeat(2)[:len(P)]
    rest = np.maximum(uniform(rest, 600), .1 * np.percentile(rest, 90))
    H = [[], [], [], []]
    for i in range(0, len(P), 2000):
        X = np.log1p(P[i:i + 2000] / (rest[i:i + 2000, None] + 1e-9) * 2)
        X = np.maximum(X - _across(uniform, X, 41), 0)
        for h, out in enumerate(H, 1):
            k = PITCHES * h * size / RATE
            j = k.astype(int)
            a = (k - j).astype(np.float32)
            out.append(X[:, j] * (1 - a) + X[:, j + 1] * a)
    del P, X
    H = [np.concatenate(x) for x in H]
    H = [np.minimum(x, median(x, 7)) for x in H]                    # a drum is over in less than that
    # An octave down has harmonics too, but nothing at its own pitch.
    S = (H[0] + H[1] * .7 + H[2] * .45 + H[3] * .3) * np.clip(H[0] / (.45 * np.maximum(H[1], H[2]) + 1e-3), .25, 1)
    all_of_it = S.copy()
    for k in (24, 38, 48):
        S[:, k:] -= .35 * _across(maximum, all_of_it, 3)[:, :-k]
    # A chord held for bars is not a tune, and down there it is mostly the chord's root.
    S -= .35 * ranked(S[::20], 41, 12).repeat(20, 0)[:len(S)] + .05 * np.maximum(14 - np.arange(Q), 0).astype(np.float32)
    return S, _across(maximum, S, 3), all_of_it


def _path(S):
    """The best sum of notes and silences: which pitch each frame has, -1 for no lead."""
    T, n = S.shape
    S = np.c_[S - OFF, np.zeros(T)]
    V = np.r_[np.full(n, -START), 0]
    cost = np.r_[np.full(n, START), 0]
    came = np.empty((T, n + 1), np.int16)
    for t in range(T):
        best = V.argmax()
        new = V[best] - cost
        k = new > V
        came[t] = np.where(k, best, np.arange(n + 1))
        V = np.where(k, new, V) + S[t]
        V -= V.max()
    p, q = np.zeros(T, int), V.argmax()
    for t in range(T - 1, -1, -1):
        p[t] = q
        q = came[t, q]
    return np.where(p == n, -1, p)


def _level(m, a, b, f):
    """dB of a note's own harmonics from a to b seconds, every 2.5 ms: their mean, so that one of them beating is not a dip."""
    size = 1024
    t = np.arange(a * RATE, b * RATE, 110).astype(int)
    waves = np.hanning(size) * np.exp(-2j * np.pi * f / RATE * np.arange(1, 6)[:, None] * np.arange(size))
    x = np.lib.stride_tricks.sliding_window_view(m, size)[np.clip(t, 0, len(m) - 2 * size)]
    A = np.abs(x @ waves.T.astype(np.complex64)) / size * 2
    g = np.sqrt(A.mean(0))
    return (20 * np.log10(A + A.mean(0) * .01 + 1e-6)) @ (g / (g.sum() + 1e-9))


def _ends(L, i0, i1):
    """Where the note really starts and ends in its level, near where the path says."""
    n, k = len(L), 5
    A = 10 ** (L / 20)
    d = np.zeros(n)
    d[k:-k] = A[2 * k:] - A[:-2 * k]
    d /= A.max()
    near = slice(max(i0 - 32, 0), i0 + 33)
    b0 = near.start + d[near].argmax()
    near = slice(max(i1 - 32, b0 + 1), i1 + 33)
    b1 = near.start + d[near].argmin() if near.start < n else i1
    if d[b0] < .15:
        b0 = i0
    if d[b1] > -.15:
        b1 = i1
    top = np.median(L[b0:b1 + 1])
    low = L < top - 9
    # It may swell in: it starts where it first comes up out of the quiet to stay.
    b0 = next((i for i in range(max(b0 - 56, 1), b0) if low[max(i - 6, 0):i].all() and L[i:i + 6].max() > top - 7 and low[i:b0].mean() < .25), b0)
    return b0, b1, low


def _parts(L, b0, b1, low):
    """Silent long enough to hear, or struck again: two notes."""
    edge = np.flatnonzero(np.diff(np.r_[0, low[b0:b1 + 1], 0].astype(int))) + b0
    z = b0
    for g0, g1 in zip(edge[::2], edge[1::2]):
        if g0 - b0 < 4 or b1 - g1 < 4:
            continue
        if (g1 - g0) * STEP > .045 or L[g1:g1 + 16].max() > L[max(g0 - 16, 0):g0].max() + 5:
            yield z, g0
            z = g1
    yield z, b1


def _sure(o):
    """Stands out, beats its rivals, lasts, and its level really changes."""
    d = o[:, 1] - o[:, 0]
    leap = np.array([min([abs(o[j, 2] - x[2]) for j in (i - 1, i + 1) if 0 <= j < len(o) and max(o[j, 0] - x[1], x[0] - o[j, 1]) < .5] or [0]) for i, x in enumerate(o)])
    c = np.clip(.3 * (o[:, 4] - 1) + .3 * (o[:, 4] - o[:, 5]) + .4 * (np.minimum(d, .8) - .2) + .06 * np.minimum(o[:, 6] - 6, 0) + .015 * np.clip(o[:, 6] - 6, 0, 14), 0, 1)
    # A tune seldom leaps an octave there and back; a blip on a pitch that sounds before and after it is a held chord.
    return c - .025 * np.maximum(leap - 17, 0) - .5 * np.clip((.2 - d) / .05, 0, 1) * np.clip((o[:, 7] - .45) / .15, 0, 1)


def notes(m, sure=.12):
    """[start, end, pitch in quarter tones, loudness 0..1, how sure 0..1] of each, in seconds."""
    S, M, whole = _standing_out(m)
    p = _path(np.minimum(M, 4))
    T = len(p)
    pad = np.pad(m, (512, 4096))
    cut = np.flatnonzero(np.diff(p, prepend=-1, append=-1))
    out = []
    for s, e in zip(cut, cut[1:]):
        if p[s] < 0:
            continue
        lo = max(p[s] - 2, 0)
        q = lo + S[s:e, lo:p[s] + 3].mean(0).argmax()
        a = max(s / 100 - .1, 0)
        L = _level(pad, a, e / 100 + .1, PITCHES[q])
        b0, b1, low = _ends(L, int((s / 100 - a) / STEP), min(int((e / 100 - a) / STEP), len(L) - 1))
        for u, v in _parts(L, b0, b1, low):
            if (v - u) * STEP < .06:
                continue
            f0 = int(round((a + u * STEP) * 100))
            f1 = max(int(round((a + v * STEP) * 100)), f0 + 1)
            rival = np.abs(np.arange(Q) - q) > 2
            rival[[j for j in (q + 24, q + 38, q + 48, q - 24) if 0 <= j < Q]] = False
            around = min(np.median(z) for z in (L[max(u - 20, 0):max(u - 5, 1)], L[v + 5:v + 20]) if len(z))
            out.append((a + u * STEP, a + v * STEP, q, L[u:v + 1].max(), M[f0:f1, q].mean(), S[f0:f1][:, rival].max(1).mean(),
                        np.median(L[u:v + 1]) - around, (whole[max(f0 - 100, 0):f1 + 100, q] > .6 * np.median(whole[f0:f1, q])).mean()))
    if not out:
        return np.zeros((0, 5))
    o = np.array(out)
    o = o[np.argsort(o[:, 0])]
    o[:-1, 1] = np.minimum(o[:-1, 1], o[1:, 0])
    c = _sure(o)
    o[:, 3] = np.clip((o[:, 3] - np.percentile(o[:, 3], 95) + 24) / 24, 0, 1)
    o[:, 4] = np.maximum(c, 0)
    return o[(c > sure) & (o[:, 1] - o[:, 0] > .08), :5]
