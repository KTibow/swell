"""What the background has to know about a song: when its kicks, claps and other hits come and how hard, how big each part is, where it
drops, and what its lead does. All from the song without its voice, since the lyrics are the voice.

hear() returns a dict. Times are in seconds, curves have one value per frame at 60 Hz unless it says otherwise.
  n        how many frames there are
  hits     every hit: time, how sure it's a kick, a clap, a hat, how bright it is, then its level in dB, low and high
  kick     [time, sureness, dB], and snare the same for claps
  drop     [time, strength] where a part starts much bigger than the one before, right on its first hit
  notes    [start, end, pitch, loudness 0..1, how sure 0..1] of the lead
  lead     the lead as something to follow, see lead.follow
  flux     how suddenly the low and the high half get louder, 300 times a second
  on       0 when the band stops, and in the gaps of a chopped wall
  size     how big this part is, between the song's quietest and its loudest
  sub, bp  the bass: how loud, and how high
  ch       the harmony of the beat it's in, as a place: a chord has one place all song long
  beats, bars, sung   as given: beat times, the times of the bars' first beats, and [start, end] of what's sung
"""
import numpy as np

from .filters import RATE, gaussian, maximum, median, spectra, uniform
from .lead import follow
from .notes import notes

FPS = 60
HOP = 147                                # 300 Hz, for finding hits


def env(x, up, down):
    """Follows x, with so many seconds to rise and to fall."""
    y, s = np.zeros_like(x), 0.0
    ku, kd = 1 - np.exp(-1 / FPS / up), 1 - np.exp(-1 / FPS / down)
    for i, v in enumerate(x.tolist()):
        s += (v - s) * (ku if v > s else kd)
        y[i] = s
    return y


def db(x):
    return 20 * np.log10(x + 1e-6)


def _rel(x, r=30, top=98):
    return np.clip((db(x) - db(max(np.percentile(x, top), .01)) + r) / r, 0, 1)     # silence isn't loud for silence


def _rise(x):
    """How many dB louder than a moment ago, against the song's own level."""
    d = db(x + np.percentile(x, 98) * .03)
    return np.maximum(d - np.minimum.reduce([np.roll(d, k) for k in (6, 9, 12)]), 0)


def _hits(b, weight, bright):
    rise = {"lo": _rise(b["lo"]), "mi": _rise(b["bo"] + b["mi"]), "hi": _rise(b["hi"]), "ai": _rise(b["ai"])}
    score = np.clip(rise["lo"] / 14, 0, 1.2) + np.clip(rise["mi"] / 12, 0, 1) * .7 + np.clip(rise["hi"] / 14, 0, 1) * .7 + np.clip(rise["ai"] / 14, 0, 1) * .4
    score = gaussian(score, 1.2)
    loud, low, high = _rel(b["all"]), _rel(b["lo"], 24), _rel(b["hi"], 24)
    held = np.percentile(b["lo"], 95) + 1e-9
    out = []
    for i in np.flatnonzero((score >= maximum(score, 25)) & (score > .55)):
        a = slice(max(i - 4, 0), i + 10)
        up = {k: v[a].max() for k, v in rise.items()}
        vol = .35 + .65 * loud[a].max()
        kick = 1 / (1 + np.exp(-(np.clip(up["lo"], 0, 20) - 7) / 1.5)) * low[a].max()
        clap = np.clip(up["hi"] / 11, 0, 1) * high[a].max() * (1 - .75 * kick)
        hat = np.clip(up["ai"] / 11, 0, 1) * (1 - kick) * (1 - .6 * np.clip(clap * 1.3, 0, 1))
        level = lambda x, n: db(np.sqrt((x[i:i + n] ** 2).mean()))
        out.append((i * HOP / RATE, kick * vol, clap * vol, hat * loud[a].max(), bright[a].sum() / (weight[a].sum() + 1e-9), level(b["lo"], 42), level(b["hi"], 27)))
    return np.array(out).reshape(-1, 7)


def _drops(L, low, hits):
    lv, n = median(uniform(L, 9), 121), len(L)
    top = lambda v, i: np.percentile(v[max(i, 0):i + 11], 75) if len(v[max(i, 0):i + 11]) else 0.
    def step(v, k):
        d = np.roll(v, -k) - np.roll(v, k)
        d[:k] = d[-k:] = 0
        return np.clip(d, 0, 1)
    new = step(lv, 40) + step(uniform(low, 121), 61) * .8
    out = []
    for i in np.flatnonzero((new >= maximum(new, 360)) & (new > .42)):
        near = hits[abs(hits[:, 0] - i / FPS) < 1.4]
        if len(near):
            before = lambda v, j: v[max(j - 40, 0):max(j - 1, 1)].mean()
            jump = np.array([top(L, j + 3) - before(L, j) + .8 * (top(low, j + 3) - before(low, j)) for j in (near[:, 0] * 60).astype(int)])
            out.append((near[int(np.argmax(jump > .85 * jump.max()))][0], min(1, new[i])))
    return np.array(sorted(set(out))).reshape(-1, 2)


def _size(L, drops):
    """Steps exactly where a drop does."""
    n = len(L)
    lv = gaussian(median(uniform(L, 9), 241), 6)
    a, b = np.percentile(lv[lv > .1], [8, 92]) if (lv > .1).any() else (0, 1)
    a = min(a, b - .22)
    lv = np.clip((lv - a) / (b - a), 0, 1)
    for t, _ in drops:
        i = int(t * 60)
        after = np.median(lv[min(i + 90, n - 1):i + 240]) if i + 91 < n else lv[-1]
        before = np.median(lv[max(i - 240, 0):max(i - 60, 1)])
        if after > before:
            lv[i:i + 90] = np.maximum(lv[i:i + 90], after)
            lv[max(i - 60, 0):i] = np.minimum(lv[max(i - 60, 0):i], before)
    return env(lv, .02, .5)


def _bass_pitch(m, n):
    f = np.fft.rfftfreq(8192, 1 / RATE)
    use = (f >= 32) & (f < 140)
    X = np.concatenate([p[:, :len(use)][:, use] for p in spectra(m, RATE // FPS, 8192)])[:n] ** 2
    c = (X ** 2 * np.log2(f[use])).sum(1) / ((X ** 2).sum(1) + 1e-12)
    w = np.sqrt(X.sum(1))
    w = w / (np.percentile(w, 95) + 1e-9) + 1e-4
    c = gaussian(median(c, 7) * w, 2) / gaussian(w, 2)
    a, b = np.percentile(c, [4, 96])
    return np.pad(np.clip((c - a) / (b - a + 1e-6), 0, 1), (0, max(0, n - len(c))), mode="edge")


def _tones(x):
    """How much of each of the twelve notes there is, ten times a second, without the drums."""
    size, hop = 8192, RATE // 20
    f = np.fft.rfftfreq(size, 1 / RATE)
    use = np.flatnonzero((f > 60) & (f < 2200))
    pitch = 12 * np.log2(f[use] / 440) + 69
    tall = []
    for s in spectra(x, hop, size, use[-1] + 24):
        # A tone stands out from the pitches next to it, a drum doesn't.
        near = np.median(np.lib.stride_tricks.sliding_window_view(np.pad(s, ((0, 0), (20, 20)), mode="edge"), 41, axis=1), axis=-1)
        tall.append(np.maximum(0, s - near)[:, use] ** 0.7)
    s = np.concatenate(tall)
    tune = np.angle((s.sum(0) * np.exp(2j * np.pi * pitch)).sum()) / 2 / np.pi     # not every song is at 440
    note = pitch - tune
    weight = np.exp(-((note - 60) / 24) ** 2) * np.clip(1 - 2 * np.abs(note - np.rint(note)), 0, 1)
    of = np.rint(note).astype(int) % 12
    twelve = np.stack([(s * weight)[:, of == k].sum(1) for k in range(12)], 1)
    return twelve[:len(twelve) // 2 * 2].reshape(-1, 2, 12).mean(1)


def _chords(x, n, beats):
    tones = _tones(x)
    end = len(tones) / 10
    beats = beats[beats < end - 0.2]
    if len(beats) < 9:
        beats = np.arange(0, max(end - 0.2, 0.5), 0.5)
    total = np.r_[np.zeros((1, 12)), np.cumsum(tones, 0)]
    at = lambda t: np.stack([np.interp(np.minimum(t, end) * 10, np.arange(len(total)), total[:, k]) for k in range(12)], 1)
    each = at(np.r_[beats[1:], end]) - at(beats)
    size = np.linalg.norm(each, axis=1, keepdims=True)
    each = each / (size + 1e-9)
    # Beats that sound alike become the same: each is averaged with every other in the song by how close they are.
    alike = np.exp((each @ each.T - 1) / 0.025) * size.T
    each = alike @ each / (alike.sum(1, keepdims=True) + 1e-9)
    off = each - each.mean(0)
    spot = off @ np.linalg.svd(off, full_matrices=False)[2][:3].T
    spot = np.clip(spot / (np.percentile(np.abs(spot), 95) + 1e-6), -1, 1)
    return spot[np.clip(np.searchsorted(beats, np.arange(n) / FPS + .05) - 1, 0, len(spot) - 1)]


def voiced(voice):
    """[start, end] of each stretch with a voice in it, for a song without timed lines. What leaks into the voice's stem is well under it."""
    k = RATE // 10
    level = db(np.sqrt(uniform((voice[:len(voice) // k * k].reshape(-1, k) ** 2).mean(1), 5)))
    on = np.flatnonzero(np.diff(np.r_[0, (level > max(np.percentile(level, 97) - 18, -45)).astype(int), 0]))
    return on.reshape(-1, 2) / 10


def hear(m, beats=(), bars=(), sung=()):
    """m is mono at 44.1 kHz."""
    n = int(len(m) / RATE * FPS)
    f = np.fft.rfftfreq(1024, 1 / RATE)
    edges = {"lo": (30, 130), "bo": (130, 400), "mi": (400, 2500), "hi": (2500, 7000), "ai": (7000, 16000), "all": (0, RATE)}
    b, weight, bright, P = {k: [] for k in edges}, [], [], []
    for p in spectra(m, HOP, 1024):
        for k, (lo, hi) in edges.items():
            b[k].append(np.sqrt((p[:, (f >= lo) & (f < hi)] ** 2).sum(1)))
        weight.append(p[:, 1:].sum(1))
        bright.append(p[:, 1:] @ np.log2(f[1:]))
        P.append(p[:, f < 12000])
    b = {k: np.concatenate(v) for k, v in b.items()}
    P = np.concatenate(P)
    floor = np.percentile(P[:, 10:60], 90) * .03
    halves = [[], []]
    for i in range(0, len(P), 2000):
        d = db(P[np.arange(i - 12, min(i + 2000, len(P)))] + floor)
        up = np.maximum(d[12:] - np.maximum(d[3:-9], d[:-12]), 0)
        part = lambda lo, hi: up[:, (f[f < 12000] >= lo) & (f[f < 12000] < hi)].mean(1)
        halves[0].append(part(100, 700) + .5 * part(30, 100) + .3 * part(700, 3000))
        halves[1].append(part(3000, 12000))
    del P
    at60 = lambda x: np.interp(np.arange(n) / FPS, np.arange(len(x)) * HOP / RATE, x)
    s = {"n": n, "beats": np.asarray(beats, float), "bars": np.asarray(bars, float), "sung": np.asarray(sung, float).reshape(-1, 2), "flux": np.stack([np.concatenate(h) for h in halves])}
    s["hits"] = h = _hits(b, np.concatenate(weight), np.concatenate(bright))
    s["kick"], s["snare"] = h[h[:, 1] > .33][:, [0, 1, 5]], h[h[:, 2] > .33][:, [0, 2, 6]]
    s["sub"] = env(at60(_rel(b["lo"], 22)), .010, .070)
    L = at60(_rel(np.sqrt(uniform(b["all"] ** 2, 9)), 34))
    d = at60(db(np.sqrt(uniform(b["all"] ** 2, 5)) + np.percentile(b["all"], 98) * 1e-3))
    dip = d - np.minimum(maximum(d, 97, 48), maximum(d, 97, -48))
    s["on"] = env(np.clip((L - .12) / .25, 0, 1) * (.12 + .88 * np.clip((dip + 17) / 8, 0, 1)), .008, .06)
    s["drop"] = _drops(L, at60(_rel(b["lo"], 24)), h)
    s["size"] = _size(L, s["drop"])
    s["bp"] = _bass_pitch(m, n)
    s["ch"] = _chords(m, n, s["beats"])
    s["notes"] = notes(m)
    s["lead"] = follow(m)
    return s
