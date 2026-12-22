"""What the cells do, all song long: plan(), from what hearing.py heard to the tracks the shell plays back.

The picture is a window of twelve flat cells with straight edges. Each has a place and a size, and a point belongs to the cell for which its
distance to the place, squared, less the size is smallest (a power diagram). When a size changes, the edges move and stay parallel to
themselves. A hit pushes one cell, and the cells round it less the further away they are, so all the edges near it move outwards.
"""
import numpy as np

from .field import ease, frame, on_one, parts, runs, spring
from .filters import gaussian, maximum
from .hearing import env

CELLS, CLAP, FOUR, SMALL = 12, 3, 4, slice(7, 12)       # 0-2 are the bass, 4 the fourth beat, 5 and 6 stay quiet, the last five are the lead's, low to high
MOVED = [0, 1, 2, CLAP, FOUR, *range(7, 12)]
X, Y = np.meshgrid((np.arange(32) + .5) / 32, (np.arange(40) + .5) / 32)
GRID = np.stack([X.ravel(), Y.ravel()], 1).astype(np.float32)      # the window: 1 wide and 1.25 high, y upwards
PILL = abs(GRID[:, 1] - .625) < .03
WORDS = (GRID[:, 0] < .72) & (GRID[:, 1] > .22) & (GRID[:, 1] < 1.08)
SHARES = np.array([.36, .22, .14, .09, .06, .045, .03, .022, .015, .01, .006, .002])       # a few huge cells and a few slivers
PUSHES = np.array([0, .02, .04, .07, .1, .14, .19, .25, .32, .4, .5, .65, .85, 1.1, 1.5, 2.2])
# Six steps of light, on the scale of the shader: 0 to 4, the cover's five colours. In a loud part where nobody sings they're further apart.
STEPS, WIDE = np.array([.14, .67, 1.19, 1.71, 2.24, 3.]), np.array([0, .71, 1.43, 2.14, 2.7, 3.2])
GRAY = [14, 38, 65, 93, 148]                            # about how bright those are, of 255


def owners(at, size):
    return (-2 * GRID @ at.T.astype(np.float32) + ((at ** 2).sum(1) - size).astype(np.float32)).argmin(1)


def shares(at, size):
    """How much of the window each cell has."""
    return np.bincount(owners(at, size), minlength=CELLS) / len(GRID)


def nearness(at):
    """How much of a push on one cell each cell gets. src/lib/cells.js does the same."""
    return np.exp(-np.hypot(*np.moveaxis(at[..., :, None, :] - at[..., None, :, :], -1, 0)) / .38)


def _flaws(at, size):
    """How far a layout is from a good one: the shares above, the first bass cell not too big yet, all that hits need in sight, also in the
    pill, few edges behind the words, and small cells that are slivers rather than crumbs."""
    o = owners(at, size)
    n = np.bincount(o, minlength=CELLS)
    a, im = n / len(GRID), o.reshape(40, 32)
    edge = np.zeros((40, 32))
    edge[:, 1:] += im[:, 1:] != im[:, :-1]
    edge[1:] += im[1:] != im[:-1]
    mean = lambda v: np.bincount(o, v, CELLS) / np.maximum(n, 1)
    (x, y), (px, py) = GRID.T, map(mean, GRID.T)
    A, B, C = mean(x * x) - px * px + 1e-4, mean(y * y) - py * py + 1e-4, mean(x * y) - px * py
    r = np.sqrt((A - B) ** 2 / 4 + C * C)
    thin = np.sqrt(((A + B) / 2 + r) / np.maximum((A + B) / 2 - r, 5e-5))
    slivers = np.sort(np.where((a > .008) & (a < .10), np.clip(thin - 1.8, 0, 2.5), 0))[-4:].sum()
    between = np.hypot(*(at[:4, None] - at[None, :4]).transpose(2, 0, 1)) + 9 * np.eye(4)
    seen = o[PILL]
    return (1.4 * abs(np.sort(a)[::-1] - SHARES).sum() + 4 * max(0, .07 - a[0]) + 3 * max(0, a[0] - .20) + 3 * max(0, .02 - a[1:3].min())
            + 4 * max(0, .08 - a[CLAP]) + 3 * max(0, a[CLAP] - .16) + 1.5 * edge.ravel()[WORDS].mean() + .06 * max(0, 4 - len(set(seen)))
            + .15 * (0 not in seen) + .15 * (CLAP not in seen) + 1.5 * max(0, .42 - between.min()) - .07 * slivers)


def _some(g, many=6):
    """A few huge cells, a few slivers: dealt at random, and the best ones made better step by step."""
    low, high = np.array([.26, .34]), np.array([.66, .92])                 # the first bass cell is near the middle, so it grows to all sides
    tries = []
    for _ in range(500):
        corners = g.uniform([-.05, -.05], [1.05, 1.3], (2, 2))
        at = np.concatenate([g.uniform([low, [.05, .6], [.2, .1], [.68, .35]], [high, [.8, 1.1], [.9, 1.1], [1., 1.]]),
                             g.uniform([-.25, -.2], [1.25, 1.45], (3, 2)), corners[[0, 0, 0, 1, 1]] + g.normal(0, .12, (5, 2))])
        size = np.r_[0, g.uniform(-.04, .02, 2), 0, g.uniform(0, .16, 3), g.uniform(-.03, .01, 5)]
        tries.append((_flaws(at, size), at, size))
    out = []
    for q, at, size in sorted(tries, key=lambda x: x[0]):
        if any(np.hypot(*(at[0] - b[0])) < .15 and np.hypot(*(at[4] - b[4])) < .5 for b, _ in out):
            continue
        for _ in range(110):
            k, at2, size2 = g.integers(CELLS), at.copy(), size.copy()
            at2[k] += g.normal(0, .07, 2)
            size2[k] += g.normal(0, .025)
            at2[CLAP], at2[0] = np.clip(at2[CLAP], [.66, .3], [1.02, 1.]), np.clip(at2[0], low, high)
            q2 = _flaws(at2, size2)
            if q2 < q:
                q, at, size = q2, at2, size2
        out.append((at, size))
        if len(out) == many:
            break
    return out


def _many(g):
    """Twelve cells of nearly one size."""
    at = g.uniform([0, 0], [1, 1.25], (CELLS, 2))
    for _ in range(7):
        o = owners(at, np.zeros(CELLS))
        at = np.array([GRID[o == k].mean(0) if (o == k).any() else g.uniform([0, 0], [1, 1.25]) for k in range(CELLS)])
    at += g.normal(0, .025, at.shape)
    left, order = list(range(CELLS)), []
    for spot in [(.46, .60), (.24, .25), (.36, 1.), (.84, .64), (.12, .7), (.62, .2), (.66, 1.05)]:
        order.append(min(left, key=lambda k: np.hypot(*(at[k] - spot))))
        left.remove(order[-1])
    return at[order + left], g.normal(0, .006, CELLS)


def _few(g, at, size):
    """Nearly empty: close up on the biggest quiet cell of a layout, the others come in from the edges."""
    best = (9,)
    for _ in range(160):
        z = g.uniform(.5, .85)
        at2, size2 = (at - g.uniform([.1, .1], [.9, 1.15])) / z + [.5, .625], size / z ** 2
        a = shares(at2, size2)
        q = abs(a[4:7].max() - .60) + 4 * np.maximum(0, .03 - a[:4]).sum()
        best = min(best, (q, at2, size2), key=lambda x: x[0])
    _, at, size = best
    for k in (0, 1, 2, CLAP) * 2:
        while shares(at, size)[k] < .035:
            size[k] += .02
    return at, size


def _reach(at, size, near, k, share):
    """How hard cell k has to be pushed to have that share of the window."""
    lo, hi = 0., 2.5
    for _ in range(11):
        m = (lo + hi) / 2
        lo, hi = (m, hi) if shares(at, size + m * near[k])[k] < share else (lo, m)
    return hi


def _lights(at, size, a, first):
    """Which step of light each cell has: the first one is the brightest, the quiet ones and the fourth beat's are dark, and neighbours are
    never alike."""
    o = owners(at, size).reshape(40, 32)
    beside = np.zeros((CELLS, CELLS), bool)
    beside[o[:, 1:], o[:, :-1]] = beside[o[1:], o[:-1]] = True
    beside |= beside.T
    step = {first: 5, CLAP: 2, 5: 0, FOUR: 1}
    for k in [k for k in range(3) if k != first] + [6] + list(np.argsort(-a[SMALL]) + 7):
        near = [v for x, v in step.items() if beside[k, x] and x != k]
        step[k] = max(range(3 if k < 3 else 1, 5), key=lambda t: min([abs(t - m) for m in near] + [3]) - .15 * abs(t - (3.5 if k < 3 else 2.5)) * (a[k] > .05))
    return [step[k] for k in range(CELLS)]


def _slits(g, at, size, near):
    """How a loud beat cuts up its cell: four straight cuts come in from its edges, each as far as `cut` says, 0 to 1. Each is (x, y, z), and
    a point p is beyond it where p.x*x + p.y*y > z - cut. The last one's piece is the bright one. It is to be a middling one on the right,
    clear of the words, and if there's none it stays away."""
    out = []
    for k in range(5):
        inside = GRID[owners(at, size + _reach(at, size, near, k, .36 if k == CLAP else .5) * near[k]) == k]
        c, best = inside.mean(0) if len(inside) else np.array([.5, .625]), (9,)
        for _ in range(40):
            th = g.uniform(0, 6.28) + np.cumsum(g.uniform(1.1, 2., 4))
            d = np.stack([np.cos(th), np.sin(th)], 1)
            along = (inside - c) @ d.T
            far = along.max(0, initial=.05)
            beyond = along > .3 * far
            n = beyond.sum(0) / len(GRID)
            words = (beyond & (inside[:, :1] < .74)).sum(0) / len(GRID)
            q = 6 * abs(n - .06) + 8 * words
            j = int(q.argmin())
            best = min(best, (q[j] + .5 * (n < .02).sum(), words[j], [i for i in range(4) if i != j] + [j], d, far), key=lambda x: x[0])
        _, words, order, d, far = best
        cuts = np.c_[d, d @ c + 1.6 * far] / (1.35 * far[:, None])
        if words > .02:
            cuts[order[3]] = [1, 0, 99]
        out.append(cuts[order])
    return np.concatenate(out)


def _layout(g, kind, at, size):
    """Everything a layout needs, its cells in the order given at the top."""
    a = shares(at, size)
    order = [0, 1, 2, CLAP, *(np.argsort(-a[4:7]) + 4)[[1, 0, 2]], *(7 + np.argsort(at[SMALL, 1] - .4 * at[SMALL, 0]))]
    at, size, a = at[order], size[order], a[order]
    near = nearness(at)
    # The same for a quiet part: the bass cells small, a twentieth of the window each, the little ones a sixtieth. The first stays in the pill.
    quiet = at.copy()
    for _ in range(5):
        small = size.copy()
        for k in (0, 1, 2, *range(7, CELLS)) * 2:
            lo, hi = -.6, .6
            for _ in range(10):
                m = (lo + hi) / 2
                lo, hi = (m, hi) if shares(quiet, small + m * np.eye(CELLS)[k])[k] < (.05 if k < 3 else .015) else (lo, m)
            small[k] += hi
        if (owners(quiet, small)[PILL] == 0).mean() > .12:
            break
        quiet[0, 1] += (.625 - quiet[0, 1]) * .5
    grown = [{k: np.maximum.accumulate([shares(p, z + m * near[k])[k] for m in PUSHES]) + np.arange(len(PUSHES)) * 1e-6 for k in MOVED} for p, z in ((quiet, small), (at, size))]
    seen = [v for v in range(3) if a[v] > .012] or [0]
    first = [v if v in seen else seen[0] for v in range(3)]
    return {"kind": kind, "at": at, "quiet": quiet, "size": size, "small": small, "share": a, "grown": grown, "slits": _slits(g, at, size, near),
            "first": first, "lights": np.array([_lights(at, size, a, v) for v in first])}


def _mirror(l):
    """The same one upside down, so the lead's cells are the other way round."""
    flip = [*range(7), *range(11, 6, -1)]
    y = lambda p: (p * [1, -1] + [0, 1.25])[flip]
    x, y_, z = l["slits"].T
    return {**l, "at": y(l["at"]), "quiet": y(l["quiet"]), "size": l["size"][flip], "small": l["small"][flip], "share": l["share"][flip], "lights": l["lights"][:, flip],
            "grown": [{k: t[flip[k]] for k in t} for t in l["grown"]], "slits": np.stack([x, -y_, z - 1.25 * y_], 1)}


def layouts(seed):
    g = np.random.default_rng(seed)
    some = _some(g)
    out = [("some", *l) for l in some] + [("many", *_many(g)) for _ in range(3)] + [("few", *_few(g, *l)) for l in some[:3]]
    out = [_layout(g, *l) for l in out]
    return out + [_mirror(l) for l in out]


def lift(l, k, part, full, o):
    """The push that takes cell k that part of the way from its rest to `full`, a share of the window, where the picture is o open."""
    push = lambda t: np.interp(t[0] + part * max(full - t[0], 0), t, PUSHES)
    return (1 - o) * push(l["grown"][0][k]) + o * push(l["grown"][1][k])


def _dealt(s, seed, heard, bars):
    """[when, layout] for each part of the song and each phrase where nobody sings, and which bass cell is the bright one, by frame."""
    pool, n, on, cut, free = layouts(seed), s["n"], s["on"], heard["cut"], heard["free"]
    # Where the beat plays, only layouts in which its four cells can get big.
    good = [l for l in pool if min(l["share"][:3]) > .012 and l["share"][FOUR] > .03 or l["kind"] != "some"] or pool
    used, side, was, chopped, phrase = np.zeros(len(good)), np.array([.5, .6]), "few", 0, 0
    deals, first = [], []                                   # first: the bright cell when a deal comes in, or None: whichever is next
    for q, (t, chop) in enumerate(sorted([(t, None) for t in cut] + heard["turns"], key=lambda x: x[0])):
        if chop is None and free[frame(s, t + .03)] == 0:
            deals.append((t, pool[q % 6]))
            continue
        kind = "few" if chop else ("some", "many", "some", "few")[phrase % 4]
        phrase += 1
        if chop and chopped:                                # a chopped riff looks like itself each time it comes back, every other time upside down
            q = (riff + len(good) // 2 * (chopped % 2)) % len(good)
        else:                                               # any other phrase has the light on another side than the last
            q = max((q for q, l in enumerate(good) if l["kind"] == kind), key=lambda q: np.hypot(*(good[q]["at"][0] - side)) - 1.5 * used[q])
        if chop:
            riff, chopped = riff if chopped else q, chopped + 1
            used[[q, (q + len(good) // 2) % len(good)]] = 9
        used[q] += 1
        side = good[q]["at"][0]
        deals.append((t, good[q]))
    bright = np.zeros(n, int)                               # another one every other bar
    since = 0
    for q, t in enumerate(bars):
        since = 0 if any(abs(c - t) < .2 for c, _ in deals) else since + 1
        bright[frame(s, t):] = (sum(c < t + .2 for c, _ in deals) - 1 + since // 2) % 3
    for (c, l), e in zip(deals, [c for c, _ in deals[1:]] + [n / 60]):
        bright[frame(s, c):frame(s, e)] = np.array(l["first"])[bright[frame(s, c):frame(s, e)]]
    return deals, bright


def _lead(s):
    """Which of its five cells the lead is in, by its height among what it has just played and is about to, and how much of a lead there is."""
    lead, n = s["lead"], s["n"]
    there = ease((lead["there"] - .2) / .45)
    sounds = np.flatnonzero((lead["there"] > .2) & (lead["level"] > .3))
    cell, k = np.zeros(n, int), 2
    for i in range(0, n, 3):
        near = lead["pitch"][sounds[np.searchsorted(sounds, i - 360):np.searchsorted(sounds, i + 360)]]
        if len(near):
            lo, hi = np.percentile(near, [6, 94])
            x = ((lead["pitch"][i] - (lo + hi) / 2) / max(hi - lo, 7) + .5) * 5
            k = k if abs(x - k - .5) < .7 else int(np.clip(x, 0, 4.99))
        cell[i:i + 3] = k
    return cell, there


def _flicker(at, size, push, light, cut, slit):
    """The share of the window that goes light, dark and light again more than three times, in the second around each frame."""
    sees, n = GRID[::2], push.shape[1]
    G = np.zeros((n, len(sees)), np.float32)
    for f in range(n):
        p = at[..., f]
        o = (-2 * sees @ p.T + (p ** 2).sum(1) - size[:, f] - push[:, f] @ nearness(p)).argmin(1)
        L = light[:, f][o]
        for k in np.flatnonzero(cut[:, f] > .02):        # the same cuts as the shader's
            mine, c = np.flatnonzero(o == k), cut[k, f]
            up = 1 - 2 * ease((light[k, f] - 1.4) / .8)
            for (x, y, z), v in zip(slit[4 * k:4 * k + 4, :, f], light[k, f] + up * np.array([.7, 1.4, -.5, 0])):
                L[mine[sees[mine] @ [x, y] > z - c]] = v
            x, y, z = slit[4 * k + 3, :, f]
            L[mine[sees[mine] @ [x, y] > z - c]] = 1.6 + 2.4 * c
        G[f] = np.interp(L, range(5), GRAY)
    hi, lo, way, turns = G[0], G[0], np.zeros(len(sees)), np.zeros(G.shape, bool)
    for f, g in enumerate(G):                            # a turn is one of more than 10 of 255
        hi, lo = np.where(way >= 0, np.maximum(hi, g), hi), np.where(way <= 0, np.minimum(lo, g), lo)
        down, up = (way >= 0) & (g < hi - 10), (way <= 0) & (g > lo + 10)
        up &= ~down
        turns[f] = down | up
        lo, hi, way = np.where(down, g, lo), np.where(up, g, hi), np.where(down, -1, np.where(up, 1, way))
    total = np.cumsum(np.pad(turns, ((31, 30), (0, 0))), 0, dtype=np.int32)
    return (total[60:] - total[:-60] > 6)[:n].mean(1)


def _calmed(at, size, push, light, cut, slit, most=.14):
    """push and cut, but where too much of the window would flicker a cell that's hit again and again stays big in between, and is cut up less.
    The first hit of a run is as strong as ever."""
    held, calm = np.stack([env(p, .001, .7) for p in push]), np.zeros(push.shape[1])
    out = push, cut
    for _ in range(6):
        over = _flicker(at, size, out[0], light, out[1], slit) > most
        if not over.any():
            break
        calm = np.minimum(calm + .3 * np.clip(1.5 * gaussian(maximum(over.astype(float), 61), 12.), 0, 1), 1)
        out = push + (held - push) * calm, cut * (1 - .85 * calm)
    return out


def plan(s, seed):
    """What hearing.hear() heard -> {track: values}, each an array of count x numbers x frames, 60 frames a second, in the names src/lib/cells.js
    has. They go with the field's own, of which this look uses zoom. seed deals the layouts: the same song always looks the same."""
    n, on, heard = s["n"], s["on"], parts(s)
    K, S, O, o, free, beats, offs = (heard[k] for k in ("kicks", "claps", "others", "open", "free", "beats", "offs"))
    I = lambda t: frame(s, t)
    solo, at = lambda t: free[I(t + .03)] > 0, lambda i: min(i + 5, n - 1)
    ones = [t for t, _, k, _ in beats if k % 4 == 0] + [t for t in s["bars"] if not solo(t)]
    deals, bright = _dealt(s, seed, heard, sorted(ones))
    starts = np.array([t for t, _ in deals])
    now = lambda t: deals[max(int(np.searchsorted(starts, t + .03, side="right")) - 1, 0)][1]

    # how hard each cell is pushed, and how far the cuts are into the five big ones
    push, cut = np.zeros((CELLS, n)), np.zeros((5, n))
    def raise_(E, k, i, h):
        E[k, i:i + len(h)] = np.maximum(E[k, i:i + len(h)], h)
    cell, led = _lead(s)
    third = np.percentile([s["bp"][min(I(t) + 6, n - 1)] for t in K[:, 0]] or [0], [36, 68])
    for q, (t, v, d) in enumerate(K):    # the bass: a cell swells as far as the note is loud and for as long as it is held, less where there's a lead
        if solo(t):
            continue
        i = I(t)
        e2 = max(I(K[q + 1, 0]), i + 1) if q + 1 < len(K) else n
        e = min(e2 + 30, i + 300, n)
        a, end = np.arange(e - i) / 60, (e2 - i) / 60
        h = np.minimum.accumulate(np.maximum(s["sub"][i:e], (a < .10) * 1.)) * on[i:e]
        h = np.maximum(ease((h - .15) / .7) * np.exp(-a * .6), 1 - ease((a - .07) / .34)) * (1 - ease((a - end + .08) / .30))
        b, open_ = s["bp"][min(i + 6, n - 1)], o[at(i)]
        k = 0 if on_one(s, t) or b < third[0] else 1 if b < third[1] else 2
        k = (k + bright[at(i)] * (open_ > .5)) % 3
        raise_(push, k, i, h * lift(now(t), k, 10 ** (d * 1.3 / 20) * (.30 + .70 * open_) * (1 - .55 * led[i]), .52, open_))
    for t, v, d in S:                    # the clap: another cell is cut up from its edges inwards and closes again
        if solo(t):
            continue
        i = I(t)
        a, v, open_ = np.arange(min(40, n - i)) / 60, v ** 1.6 * 10 ** (d / 40), o[at(i)]
        h = 1 - ease((a - .08) / .34)
        raise_(push, CLAP, i, h * lift(now(t), CLAP, v * (.42 + .58 * open_), .36, open_))
        raise_(cut, CLAP, i, h * (open_ * v + (1 - open_) * .8 * v ** .5))
    for t, h, c in O:                    # the other hits: a small cell each, by how bright they are, where there is no lead
        i, k = I(t), 7 + int(c * 5)
        a, open_, l = np.arange(min(50, n - i)) / 60, o[at(i)], now(t)
        raise_(push, k, i, (1 - led[i]) * (.35 + .65 * h) * lift(l, k, 1, max(.09, 1.8 * l["share"][k]) * open_ + .10 * (1 - open_), open_)
               * np.exp(-np.maximum(a - .10, 0) / .16) * on[i:i + len(a)])
    soft = on.copy()
    for i, e in runs(soft < .7):         # a short chop is a dent, not a collapse
        if e - i < 11:
            soft[i:e] = np.maximum(soft[i:e], .6)
    top = np.percentile([x[3] for x in beats] or [1], 70)
    hot = -9
    for t, u, k, loud in beats:          # loud and nobody sings: every beat of the bar has a cell of its own, and the hardest cut theirs up
        i, l, one = I(t), now(t), any(abs(t - starts) < .05)
        if on[i:i + 14].max() < .3:
            continue
        a = np.arange(min(I(t + u + .4), n) - i) / 60
        c = [bright[at(i)], (bright[at(i)] + 1) % 3, (bright[at(i)] + 2) % 3, FOUR][k % 4]
        full = (.66 if one else (.62, .50, .56, .46)[k % 4]) * {"some": 1, "many": .66, "few": .95}[l["kind"]] * (1 - .4 * led[i])
        h = soft[i:i + len(a)] * (1 - .5 * ease((a - .10) / max(u, .5))) * (1 - ease((a - u + .03) / .22))
        h[:5] = np.maximum(h[:5], .8)
        raise_(push, c, i, h * lift(l, c, 1 if one else .42 + .58 * loud, full, o[at(i)]))
        if one or loud >= top and t - hot > .6:
            hot = t
            raise_(cut, c, i, (1 - ease((a - .10) / .36)) * (.9 if one else .7))
    for t, u, loud in offs:              # and a hit between two beats swells the clap's
        i, l = I(t), now(t)
        a = np.arange(min(I(t + u / 2 + .3), n) - i) / 60
        raise_(push, CLAP, i, soft[i:i + len(a)] * (1 - ease((a - .09) / .28)) * lift(l, CLAP, (.4 + .6 * loud) * {"many": .55}.get(l["kind"], 1), .36, 1))
    # the lead: the cell of its pitch is there for as long as it is, in the second colour, and throbs with its level
    level, shown = s["lead"]["level"], np.zeros((CELLS, n))
    edges = np.unique([0, *(np.flatnonzero(np.diff(cell)) + 1), *map(I, starts), n])
    for i, e in zip(edges, edges[1:]):
        k, open_, there = 7 + cell[i], o[at(i)], led[i:e]
        push[k, i:e] = np.maximum(push[k, i:e], there * (.35 + .65 * level[i:e]) * lift(now(i / 60), k, 1, .16 + .20 * open_, open_))
        shown[k, i:e] = there
    push[:5], push[SMALL], cut = spring(push[:5], 7.5, 1.), spring(push[SMALL], 8.5, 1.), spring(cut, 7.5, 1.)
    shown[SMALL] = np.clip(spring(shown[SMALL], 6., 1.), 0, 1)

    hold = np.clip((on - .1) / .6, 0, 1)
    for i, e in runs(hold < .7):
        if e - i < 11:
            hold[i:e] = 1
    hold = env(hold, .012, .06)
    o, free = spring(o, 2.4, 1.), np.clip(spring(free, 2.4, 1.), 0, 1)
    lamp = np.stack([gaussian((bright == v).astype(float), 2.) for v in range(3)])
    def look(l):
        """Places, sizes and lights in this layout, as they'd be all song long."""
        dim = np.minimum(l["lights"][0], [4, 3, 3, 1, 1, 0, 2, 3, 3, 3, 3, 3])            # a quiet part keeps to the darker steps
        open_, wide = np.tensordot(STEPS[l["lights"]], lamp, (0, 0)), np.tensordot(WIDE[l["lights"]], lamp, (0, 0))
        light = STEPS[dim][:, None] * (1 - o) + open_ * o
        light = light * (1 - free) + free * (wide + (WIDE[np.minimum(dim, 1)][:, None] - wide) * .8 * (1 - hold))
        return (l["quiet"][..., None] + (l["at"] - l["quiet"])[..., None] * o, l["small"][:, None] + (l["size"] - l["small"])[:, None] * o, light,
                np.repeat(l["slits"][..., None], n, -1))
    place, size, light, slit = look(deals[0][1])
    for t, l in deals[1:]:
        i = I(t)
        u = np.ones(n - i)
        u[0] = 0
        u = spring(u, 1.7 if free[i] > .5 else 2.4, 1.)
        for was, to, u_ in zip((place, size, light, slit), look(l), (u, u, u, 1)):
            was[..., i:] += (to[..., i:] - was[..., i:]) * u_
    light += (3. - light) * shown * .9
    push, cut = _calmed(place, size, push, light, cut, slit)
    return {"cell_at": place, "cell_size": size[:, None], "cell_push": push[:, None], "cell_tone": np.stack([light, shown], 1), "cell_cut": cut[:, None], "cell_slit": slit}
