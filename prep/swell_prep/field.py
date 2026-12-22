"""What the background does, all song long: plan(), from what hearing.py heard to the tracks the shell plays back.

The picture is the height of a field of soft hills, height(p) = a gentle slope, bent, plus ten stretched bumps, each with a place of its own:
three for the bass, one for the clap, one for the fourth beat, and five for the other hits, dull to bright from left to right. The lead is a hill
apart, in the second colour. It goes where the pitch goes, from low to high along a road across the picture, and is as big as the lead is
loud at that moment, not at the hits. A change of loudness runs outwards from its middle, which is why the shader has the last quarter second.
"""
import numpy as np

from .filters import gaussian, maximum
from .hearing import FPS, HOP, RATE, env

HILLS, CLAP, FOUR, OTHER = 10, 3, 4, slice(5, 10)    # 0-2 are the bass
PAST = {"level": 16, "swing": 16}                     # frames of the lead's loudness the shader has: now, and the 15 before
ROOM = .42                                           # how much lower the drums' hills are while there's a lead


def ease(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def spring(x, hz, z):
    """Follows x (each row of it) like a weight on a spring: goes past, comes back, settles."""
    x, w = np.asarray(x, float), 2 * np.pi * hz
    step, push = np.array([[1, 0], [0, 1.]]), np.zeros(2)
    once = np.array([[1 - w * w / 57600, (1 - 2 * z * w / 240) / 240], [-w * w / 240, 1 - 2 * z * w / 240]])
    for _ in range(4):
        step, push = once @ step, once @ push + np.array([w * w / 57600, w * w / 240])
    (a, b), (c, d), (e, f) = *step.tolist(), push.tolist()
    y = np.empty_like(x)
    for row, out in zip(np.atleast_2d(x), np.atleast_2d(y)):
        p, v = float(row[0]), 0.
        for i, to in enumerate(row.tolist()):
            p, v = a * p + b * v + e * to, c * p + d * v + f * to
            out[i] = p
    return y


def runs(on):
    """Where it's true: [start, end) of each stretch."""
    e = np.flatnonzero(np.diff(np.r_[0, np.asarray(on, int), 0]))
    return list(zip(e[::2], e[1::2]))


def thin(v, gap):
    """Without the weaker of two that are too close."""
    return np.array([x for x in v if not ((abs(v[:, 0] - x[0]) < gap) & (v[:, 1] > x[1])).any()]).reshape(-1, v.shape[1])


def grid(s, a, b, beat):
    """The beat of a loud part, from its first hit on: its exact length (.35 to .72 s), and when the first one is."""
    while beat > .72:
        beat /= 2
    while beat < .35:
        beat *= 2
    low = maximum(s["flux"][0], 7)
    t = np.arange(len(low)) * HOP / RATE
    b, best = min(b, a + 60), (0,)
    for u in beat * np.linspace(.985, 1.015, 121):
        first = a + u * np.arange(int((b - a) / u) - 1)
        v = np.interp(first[:, None] + np.arange(0, u, .015), t, low).mean(0)
        k = int(v.argmax())
        best = max(best, (v[k], u, k * .015))
    _, u, phase = best
    return u, a + phase - (u if phase > u - .1 else 0)


def phrases(s, beats, solo, u):
    """Where the picture is dealt anew while nobody sings: the bars (four beats, counted from the drop) where chords, bass, chops and
    drums change most, 7 to 20 s apart: often enough that a long one isn't one picture all along, not so often that nothing lands there."""
    F = np.stack([np.r_[2 * s["ch"][int(t * 60) + 4:int((t + u) * 60)].mean(0), s["bp"][int(t * 60) + 4:int((t + u) * 60)].mean(),
                        s["on"][int(t * 60):int((t + u) * 60)].mean(), .03 * s["flux"][:, int(t * 300):int((t + u) * 300)].max(1)] for t in beats[:-1]])
    out = []
    for a, b in runs(solo[:len(F)]):
        a = -(-a // 4) * 4
        c = list(range(a, b, 4))
        if not c:
            continue
        v = np.array([np.abs(F[i:i + 4].mean(0) - F[max(i - 4, 0):i].mean(0)).sum() if i >= 4 else 0 for i in c])
        v = v / (np.percentile(v, 90) + 1e-6) + np.array([.35 * (i % 8 == 0) + .3 * (i % 16 == 0) for i in c])
        best = {0: (0, None)}
        for y in range(1, len(c)):
            q = [(best[x][0] + v[y] - .25 * abs(np.log2((c[y] - c[x]) * u / 10)), x) for x in best if 7 < (c[y] - c[x]) * u < 20.5]
            if q:
                best[y] = max(q)
        y = max(best, key=lambda k: best[k][0] - .5 * (len(c) - 1 - k) * 4 * u / 10)
        while y is not None:
            out.append(c[y])
            y = best[y][1]
        gap = np.array([1 - s["on"][int(beats[i] * 60) + 3:int(beats[min(i + 8, len(beats) - 1)] * 60)].mean() for i in c])
        chop = [i for x, i in enumerate(c) if x > 1 and i % 8 == 0 and abs(gap[x] - gap[x - 2]) > .05 and i + 6 < b]
        out = [i for i in out if all(abs(i - x) >= 8 for x in chop)] + chop
    return sorted(out)


def layout(g):
    """Places on a window 1 wide and 1.25 high, y upwards. The bass comes in from three different edges, the clap from a fourth, the other
    hits stand side by side."""
    r, g2 = g.uniform, np.random.default_rng(g.integers(1 << 30))
    th, turn = r(0, 6.28), g.choice([-1, 1])
    def at(a, k):
        return np.array([.5 + k * .56 * np.cos(a), .625 + k * .68 * np.sin(a)]), a
    edge = [at(th + turn * 1.57 * i + r(-.25, .25), r(*q)) for i, q in enumerate([(.45, .7), (.8, 1.), (.8, 1.), (.75, .95)])]
    edge.append(at(th + turn * .78 + r(-.3, .3), r(.5, .9)))
    size = [(.36, .27), (.34, .23), (.34, .23), (.30, .19), (.30, .2)]
    angle = [a + r(-.5, .5) for _, a in edge]                                         # long side pointing inwards
    up = g.choice([-1, 1])
    x = np.linspace(.08, .98, 5) + g.normal(0, .025, 5)
    y = .625 + up * np.linspace(-.30, .30, 5) + g.normal(0, .06, 5)
    P = np.concatenate([[p for p, _ in edge], np.stack([x, y], 1)])
    size += [(r(.26, .34), r(.115, .15)) for _ in x]
    angle += [1.57 + r(-.45, .45) for _ in x]
    S = np.array([(np.cos(a) ** 2 / l ** 2 + np.sin(a) ** 2 / w ** 2, np.cos(a) * np.sin(a) * (l ** -2 - w ** -2), np.sin(a) ** 2 / l ** 2 + np.cos(a) ** 2 / w ** 2)
                  for (l, w), a in zip(size, angle)]) / 2
    d = r(0, 6.28)
    rest = np.r_[r(.5, 1.), r(.0, .5), r(-.8, .3), r(-.5, .5), r(-.8, .2), r(-.5, .4, 5)]
    return {"road": road(g2, P), "P": P, "S": S, "rest": rest, "slope": 1.7 * np.array([np.cos(d), np.sin(d)]), "wave": r(0, 6.28, 4), "mass": np.array([l * w * 6.28 / 1.25 for l, w in size])}


def road(g, P):
    """The lead's way from its lowest to its highest note, as three points: across the picture, always upwards, bent, and as far from the bass
    as it can be."""
    best = (-1, None)
    for _ in range(24):
        a, middle = g.uniform(.45, 2.7), np.array([.5, .6]) + g.normal(0, .05, 2)
        half = .36 * np.array([np.cos(a), np.sin(a) * (1.15 if abs(np.cos(a)) < .7 else 1)])
        bend = g.choice([-1, 1]) * g.uniform(.08, .16) / .36 * np.array([-half[1], half[0]])
        way = np.array([middle - half, middle + bend, middle + half])
        if abs(2 * bend[1]) < half[1]:                   # bent more than that, its highest notes would come down again
            best = max(best, (sum(min(np.hypot(*(p - z)), .6) for p in P[:3] for z in way), way), key=lambda x: x[0])
    return best[1]


def travel(pitch, led, deals):
    """Where the lead's hill is: its head, which is at a new note within 3 frames, and its tail, which takes 10, so a leap is a stroke across
    the picture. The road is as long as the notes of this part are far apart. x and y x frames, twice."""
    X = np.zeros((2, len(pitch)))
    start = [0, *(int(round(c * 60)) for c, _ in deals[1:]), len(pitch)]
    for (_, l), a, b in zip(deals, start, start[1:]):
        if b <= a:
            continue
        near = slice(max(a - 1, 0), b)
        q = pitch[near][led[near] > .4]
        lo, hi = np.percentile(q, [4, 96]) if len(q) > 30 else (30, 50)
        u = np.clip((pitch[a:b] - (lo + hi) / 2) / max(hi - lo, 9), -.575, .575) + .5
        low, mid, high = l["road"][:, :, None]
        X[:, a:b] = (1 - u) ** 2 * low + 2 * u * (1 - u) * (2 * mid - (low + high) / 2) + u * u * high
    return spring(X, 8.5, .9), spring(X, 3.2, 1.)


def breath(level, led):
    """The lead's loudness as its hill shows it, a frame early like the hits, and how far that is from its average, softly. What swings faster
    than about three times a second keeps its rhythm but not all of its depth, or the hill would flash."""
    v = gaussian(np.r_[level[1:], level[-1]], .8)
    slow = gaussian(v, 45)
    v = np.clip(v + .5 * (v - slow), 0, 1.1)
    fast = v - gaussian(v, 5)
    deep = np.sqrt(gaussian(fast * fast, 20)) / .14
    v = v - fast * (1 - (1 + deep ** 4) ** -.25)
    return v, .2 * np.tanh(gaussian(v - slow, 1.6) / .2) * led


def openness(size):
    """How open the picture is: near 0 in a quiet part, 1 in a loud one, held so that a part has one state."""
    x = ease((size - .42) / .38)
    out, h = np.empty(len(x)), round(x[0] * 4) / 4
    for i, v in enumerate(x):
        if abs(v - h) > .16:
            h = round(v * 4) / 4
        out[i] = h
    return out


def frame(s, t):
    """A frame early: the eye is slower than the ear."""
    return int(np.clip(int(round(t * 60)) - 1, 0, s["n"] - 1))


def on_one(s, t):
    """Whether a bar starts there."""
    return abs(np.r_[s["bars"], -9.] - t).min() < .09


def parts(s):
    """What a song asks of a background, whatever it looks like, from what hearing.hear() heard:
      kicks, claps, others   [time, sureness, dB under the loudest], the same, and [time, loudness, how bright 0..1]
      open                   how open the picture is, by frame. free: 1 where it's loud and nobody sings, so the beat itself plays
      cut                    where the picture is dealt anew: the start, a drop, the kick leaving or coming back where the song is suddenly smaller or bigger
      beats, offs            in the free parts: [time, length, number, loudness] of every beat, [time, length, loudness] of what's half way to the next
      turns                  and where their phrases start: [time, whether it's a chopped part]"""
    n, on = s["n"], s["on"]
    I = lambda t: frame(s, t)
    K, S = thin(s["kick"], .13), thin(s["snare"], .16)
    for v in (K, S):
        if len(v):
            v[:, 2] = np.minimum(0, v[:, 2] - np.percentile(v[:, 2], 90))       # dB under this song's loudest ones
    if len(S):
        S[:, 1] = np.minimum(1, S[:, 1] / np.percentile(S[:, 1], 90))
    known = np.r_[K[:, 0], S[:, 0], -9.]
    O = np.array([[t, h, c] for t, _, _, h, c, _, _ in s["hits"] if abs(known - t).min() > .05] or [[1, 0, 0]])
    lo, hi = np.percentile(O[:, 2], [8, 92])
    O[:, 2] = np.clip((O[:, 2] - lo) / (hi - lo + 1e-6), 0, .999)
    o = openness(s["size"])

    # sections: a drop, the kick leaving, the kick coming back. A long way between two kicks says nothing by itself: slow drums have that
    # all the time, and while a song only grows the picture it has should grow with it. So the size has to jump there too.
    hits = s["hits"][:, 0]
    near = lambda t, d: np.median(o[max(I(t + min(d, 0)), 0):I(t + max(d, 0)) + 1])
    size = lambda t: np.median(s["size"][I(t - .25):I(t + .25) + 1])
    jump = lambda t: abs(size(t + .75) - size(t - .75)) > .25
    cut = [c for c in s["drop"][:, 0] if max(near(c - .2, -2), near(c + .2, 2)) > .4]
    far = lambda t: all(abs(t - c) > 1.4 for c in cut)
    for a, b in zip(np.r_[0, K[:, 0]], np.r_[K[:, 0], n / 60]):
        if b - a > 2.2:
            later = hits[(hits > a + .3) & (hits < b)]
            if len(later) and a > 1 and far(later[0]) and jump(later[0]):
                cut.append(float(later[0]))
            if b < n / 60 - 1 and far(b) and jump(b):
                cut.append(float(b))
    cut = [0.] + sorted(cut)

    # loud and nobody sings: the beat itself plays, and the picture is dealt anew every phrase
    beats, offs, free, turns = [], [], np.zeros(n), []
    flux = maximum(s["flux"][0], 13)
    t3 = np.arange(len(flux)) * HOP / RATE
    for a, b in runs(o > .7):
        a, b = a / 60, b / 60
        a = min([c for c in cut if abs(c - a) < .6] or [a], key=lambda c: abs(c - a))
        q = s["beats"][(s["beats"] >= a) & (s["beats"] < b)]
        if b - a < 6 or len(q) < 6:
            continue
        u, t0 = grid(s, a, b, float(np.median(np.diff(q))))
        T0 = t0 + u * np.arange(int((b - a) / u) + 1)
        T0 = np.maximum(T0[T0 <= n / 60], 0)
        mute = np.array([not ((s["sung"][:, 0] < t + 1.5) & (s["sung"][:, 1] > t - .3)).any() for t in T0])
        solo = np.zeros(len(T0), bool)
        for x, y in runs(mute):
            if (y - x) * u >= 7:
                solo[x:y] = True
        if not solo.any():
            continue
        if .06 < t0 - a < .72 and solo[0] and a in cut:        # a drop with a pick-up: the picture opens on the beat
            c = I(a - .1)
            o[c:I(t0)] = o[max(c - 1, 0)]
            cut[cut.index(a)] = t0
        loud = np.interp(T0, t3, flux)
        top = np.percentile(loud[solo], 88) + 1e-6
        half = np.interp(T0 + u / 2, t3, flux) / top
        for i in np.flatnonzero(solo[:-1]):
            free[I(T0[i]):I(T0[i + 1])] = 1
            beats.append((T0[i], u, i, min(1, loud[i] / top) ** .6))
            if half[i] > .33:
                offs.append((T0[i] + u / 2, u, min(1, half[i])))
        for i in phrases(s, T0, solo, u):
            chop = 1 - on[I(T0[i]) + 4:I(T0[i] + 8 * u)].mean() > .05
            if b - T0[i] > 2 and all(abs(T0[i] - c) > (1.4 if chop else 4) for c in cut):
                turns.append((T0[i], chop))
    return {"kicks": K, "claps": S, "others": O, "open": o, "cut": cut, "free": free, "beats": beats, "offs": offs, "turns": turns}


def plan(s, seed):
    """What hearing.hear() heard -> {track: values}, each an array of count x numbers x frames, 60 frames a second. The names and shapes are
    the shader's own uniforms (src/ui/swellEffect.js, one moment of it in src/lib/field.js). seed deals the layouts: the same song always looks the same."""
    n, on, heard = s["n"], s["on"], parts(s)
    K, S, O, o, cut, free, beats, offs, turns = (heard[k] for k in ("kicks", "claps", "others", "open", "cut", "free", "beats", "offs", "turns"))
    I, one, hits = (lambda t: frame(s, t)), (lambda t: on_one(s, t)), s["hits"][:, 0]
    g = np.random.default_rng(seed)
    riff = layout(g)
    deals = [(c, riff if chop else layout(g)) for c, chop in sorted([(c, False) for c in cut] + turns)]     # a chopped riff looks like itself each time it comes back
    solo = lambda t: free[I(t + .03)] > 0

    # how far each hill is up
    E = np.zeros((HILLS, n))
    led = ease((np.clip(s["lead"]["there"], 0, 1) - .15) / .45)       # how much of a lead there is
    at = lambda i: min(i + 5, n - 1)
    def raise_(k, i, h):
        E[k, i:i + len(h)] = np.maximum(E[k, i:i + len(h)], h)
    third = np.percentile([s["bp"][min(I(t) + 6, n - 1)] for t in K[:, 0]] or [0], [36, 68])
    for q, (t, v, d) in enumerate(K):    # the bass: its hill rises as far as the note is loud and stays for as long as it is held
        if solo(t):
            continue
        i = I(t)
        e2 = max(I(K[q + 1, 0]), i + 1) if q + 1 < len(K) else n
        e = min(e2 + 30, i + 300, n)
        a, end = np.arange(e - i) / 60, (e2 - i) / 60
        h = np.minimum.accumulate(np.maximum(s["sub"][i:e], (a < .10) * 1.)) * on[i:e]
        h = np.maximum(ease((h - .15) / .7) * np.exp(-a * .6), 1 - ease((a - .07) / .34)) * (1 - ease((a - end + .08) / .30))
        b = s["bp"][at(i)]
        raise_(0 if one(t) or b < third[0] else 1 if b < third[1] else 2, i, h * 4.3 * 10 ** (d * 1.3 / 20) * (.36 + .64 * o[at(i)]) * (1 - ROOM * led[i]) * (1 - .6 * led[i] * ease((a - .12) / .25)))
    for t, v, d in S:                    # the clap: from another side, short
        if solo(t):
            continue
        i = I(t)
        a = np.arange(min(40, n - i)) / 60
        raise_(CLAP, i, (1 - ease((a - .08) / .34)) * 3.6 * v ** 1.3 * 10 ** (d / 40) * (.4 + .6 * o[at(i)]) * (1 - .25 * led[i]))
    for t, h, c in O:                    # and the other hits, less so while there is a lead
        i = I(t)
        a = np.arange(min(50, n - i)) / 60
        raise_(5 + int(c * 5), i, (1 - .5 * led[i]) * (.35 + .65 * h) * (1.2 + 1.3 * o[at(i)]) * np.exp(-np.maximum(a - .10, 0) / .16) * on[i:i + len(a)])
    soft = on.copy()
    for i, e in runs(soft < .7):         # a short chop is a dent, not a collapse
        if e - i < 11:
            soft[i:e] = np.maximum(soft[i:e], .6)
    for t, u, k, loud in beats:          # loud and nobody sings: every beat of the bar has a side of its own
        i = I(t)
        if on[i:i + 14].max() < .3:
            continue
        a = np.arange(min(I(t + u + .4), n) - i) / 60
        h = soft[i:i + len(a)] * (1 - .5 * ease((a - .10) / max(u, .5))) * (1 - ease((a - u + .03) / .22))
        h[:5] = np.maximum(h[:5], .8)
        raise_((0, 1, 2, FOUR)[k % 4], i, h * (4.9 if k % 4 == 0 else 4.1 * (.45 + .55 * loud)) * (1 - ROOM * led[i]) * (1 - .5 * led[i] * ease((a - .12) / .25)))
    for t, u, loud in offs:
        i = I(t)
        a = np.arange(min(I(t + u / 2 + .3), n) - i) / 60
        raise_(CLAP, i, soft[i:i + len(a)] * (1 - ease((a - .09) / .28)) * 3. * (.4 + .6 * loud) * (1 - .35 * led[i]))
    E[:5], E[OTHER], o = spring(E[:5], 7.5, 1.), spring(E[OTHER], 9., 1.), spring(o, 2.4, 1.)

    hold = np.clip((on - .1) / .6, 0, 1)
    for i, e in runs(hold < .7):
        if e - i < 11:
            hold[i:e] = 1
    hold = env(hold, .012, .06)
    z = np.zeros(n)
    for c in s["drop"][:, 0]:            # a build: the hits of the last second before a drop each pull the picture tighter, the drop lets go
        c = min((c for c, _ in deals), key=lambda x: abs(x - c))
        q = hits[(hits > c - 1.15) & (hits < c - .05)]
        if len(q) > 3 and o[I(c + .4)] - o[I(c - .4)] > .4:
            for x in q:
                z[I(x):I(c)] += 1 / len(q)
    W = {k: np.repeat(v[..., None], n, -1) for k, v in deals[0][1].items()}
    for c, l in deals[1:]:
        i = I(c)
        u = np.ones(n - i)
        u[0] = 0
        u = spring(u, 2.4, 1.)
        for k in W:
            W[k][..., i:] += (l[k][..., None] - W[k][..., i:]) * u
    head, tail = travel(s["lead"]["pitch"], led, deals)
    away = (head + tail)[:, None] / 2 - W["P"].transpose(1, 0, 2)          # a rising hill pushes the lead away, its head further than its tail, which bends it
    push = (away / np.sqrt((away ** 2).sum(0) + .02) * E).sum(1)
    loud, swing = breath(s["lead"]["level"], led)
    # what one hill gains the rest gives up, so hits are shapes, not flashes
    level = .75 + .75 * o - .42 * (E * W["mass"]).sum(0) - (1 - hold) * (.4 + .9 * o)
    return {
        "bump": np.stack([W["P"][:, 0], W["P"][:, 1], W["rest"] * (.6 + .4 * o) + E], 1),
        "shape": W["S"],
        "base": np.stack([*W["slope"], level])[None],
        "wave": W["wave"][None],
        "zoom": (1 + .42 * spring(z, 5., .62))[None, None],
        "lead": np.concatenate([head + .034 * push, tail + .012 * push])[None],
        "there": (spring(led, 3., 1.) * hold)[None, None],
        "level": loud[None, None],
        "swing": swing[None, None],
    }
