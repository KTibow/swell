"""The lead of an instrumental as something to follow: at every moment its pitch, how loud it is right now, how much of a lead there is, and
when it strikes again. A hill that takes its height from this moves as the lead does, not as the drums do."""
import numpy as np

from .filters import RATE, gaussian, maximum, median, ranked, spectra, uniform

FPS = 60
Q = 84
PITCHES = 185. * 2 ** (np.arange(Q) / 24)       # quarter tones from F#3 up, three and a half octaves
LOW, HIGH = 8, 304                              # the lines of the fine spectrum, 21.5 Hz each, that the level is read from


def _across(filtered, x, size):
    return filtered(x.T, size).T


def _at(X, f, size):
    """Each frame at these frequencies, between the bins."""
    k = f * size / RATE
    j = k.astype(int)
    a = (k - j).astype(np.float32)
    return X[:, j] * (1 - a) + X[:, j + 1] * a


def _voices(m):
    """30 times a second, for every pitch: how far it stands out above the rest of its own frame, and not as another note's overtone (the
    best of it and its neighbours), and how loud it is against the loudest."""
    size, bins = 4096, 1200
    P = np.concatenate(list(spectra(m, RATE // 30, size, bins)))
    loud = sum(_across(maximum, _at(P, PITCHES * h, size), 3) * w for h, w in ((1, 1), (2, .84), (3, .68))) * np.sqrt(PITCHES / 500).astype(np.float32)
    loud = gaussian(loud, 1.5)
    loud = np.clip(1 + np.log(loud / (loud.max(1)[:, None] + 1e-9) + 1e-3) / 1.4, 0, 1)
    P *= np.sqrt(np.arange(bins) / 100).astype(np.float32)
    rest = np.percentile(P[:, 8:700], 75, axis=1)
    rest = np.maximum(uniform(rest, 180), .1 * np.percentile(rest, 90)).astype(np.float32)
    H = [[], [], [], []]
    for i in range(0, len(P), 2000):
        X = np.log1p(P[i:i + 2000] / (rest[i:i + 2000, None] + 1e-9) * 2)
        X = np.maximum(X - _across(uniform, X, 41), 0)
        for h, out in enumerate(H, 1):
            out.append(_at(X, PITCHES * h, size))
    H = [np.minimum(x, median(x, 3)) for x in map(np.concatenate, H)]           # a drum is over in less than that
    # An octave down has harmonics too, but nothing at its own pitch.
    S = (H[0] + H[1] * .7 + H[2] * .45 + H[3] * .3) * np.clip(H[0] / (.45 * np.maximum(H[1], H[2]) + 1e-3), .25, 1)
    all_of_it = S.copy()
    for k in (24, 38, 48):
        S[:, k:] -= .35 * _across(maximum, all_of_it, 3)[:, :-k]
    # A chord held for bars is not a tune, and down there it is mostly the chord's root.
    S -= .35 * ranked(S[::6], 41, 12).repeat(6, 0)[:len(S)] + .05 * np.maximum(14 - np.arange(Q), 0).astype(np.float32)
    return np.minimum(np.maximum(S, .9 * _across(maximum, S, 3)), 4), loud


def _tune(clear, loud):
    """Which pitch to follow, always one: of the voices that stand out the loud one, and rather the upper one. A leap costs, a wide one a
    little more, a glide nearly nothing."""
    S = (clear + 2 * loud + 1.5 * np.arange(Q) / Q).astype(np.float32) / 3
    T, far = len(S), np.abs(np.arange(Q)[:, None] - np.arange(Q))
    cost = np.where(far == 0, 0, np.where(far == 1, .5, 2.2 + .05 * np.minimum(far, 24))).astype(np.float32)
    V, came, every = S[0].copy(), np.empty((T, Q), np.int16), np.arange(Q)
    for t in range(1, T):
        q = V - cost
        came[t] = best = q.argmax(1)
        V = q[every, best] + S[t]
        V -= V.max()
    p = np.empty(T, int)
    p[-1] = V.argmax()
    for t in range(T - 1, 0, -1):
        p[t - 1] = came[t, p[t]]
    leaps = np.flatnonzero(np.abs(np.diff(p)) > 1) + 1
    for a, b in zip(leaps, leaps[1:]):
        if b - a < 3:                           # less than a tenth of a second between two leaps is a slip
            p[a:b] = p[a - 1]
    return p.repeat(2)


def _kicks(P):
    """Frames where the bottom of the spectrum jumps up, over most of its width."""
    b = np.log(P + 1e-4 * np.percentile(P, 98, axis=0) + 1e-12)
    jump = np.zeros(len(P))
    jump[2:-2] = np.clip(b[4:] - b[:-4], 0, 4).mean(1)
    return np.flatnonzero((jump > .9) & (jump == maximum(jump, 9))) + 1


def _bridge(c, kicks):
    """The mix ducks under a kick: from just before it to where it is back the level is never below the straight line across. If it was silent
    before the kick, the lead was struck with it and there is nothing to mend."""
    c, s = c.copy(), gaussian(c, .9)
    for k in kicks:
        if k < 8 or k > len(c) - 17:
            continue
        u, q = s[k - 6:k - 2].min(), s[k + 2:k + 15]
        j = k + 2 + (np.argmax(q > .95 * u) if q.max() > .95 * u else q.argmax())
        if q.max() < 1.6 * u and s[j] > .5 * u:
            c[k - 3:j + 1] = np.maximum(c[k - 3:j + 1], np.linspace(u, s[j], j - k + 4))
    return c


def _alike(x, y, size):
    """How x and y go together around each moment, -1..1."""
    return uniform(x * y, size) / np.sqrt(uniform(x * x, size) * uniform(y * y, size) + 1e-12)


def _filled(x, trust):
    """x smoothed, and where it can't be trusted, what comes next: what comes out of a drum was struck with it."""
    ahead = .192 * .808 ** np.arange(40)
    after = lambda v: np.convolve(v[::-1], ahead)[:len(v)][::-1]
    return (gaussian(x * trust, .72) + .05 * after(x * trust)) / (gaussian(trust, .72) + .05 * after(trust) + 1e-9)


def _levels(P, f, kicks):
    """How loud the lead is against its own last moments, two ways, from the lines of the spectrum:
      shared    what all the lines do together, those of the followed pitch first. A chop, a stab or a tremolo moves them all
      own       the followed pitch by itself, whose strongest harmonics lead. A rich synth's voices are detuned and beat, each line on its own
    Also how much of what is shared is only that beating, and how loud the followed pitch is."""
    n = P.shape[1]
    fr = (np.arange(LOW, LOW + n) * RATE / 2048).astype(np.float32)
    f = f[:, None].astype(np.float32)
    h = fr / f
    near = np.exp(-.5 * (np.abs(h - np.maximum(np.round(h), 1)) * f / 16) ** 2)
    lg = np.log(P + 1e-9)
    W = np.maximum(uniform(lg - _across(uniform, lg, 9), 19), 0) * (.1 * (fr > 450) + near / np.maximum(h, 1) ** .25 * 2)
    # A drum fills the gaps between the lines too: by as much as those jump up, the lines are not believed.
    g = np.median(P.reshape(len(P), -1, 8), 2)
    jump = np.maximum(g - ranked(g[::3], 21, 8).repeat(3, 0)[:len(P)], 0).repeat(8, 1)
    top = maximum(gaussian(P, 1.2), 73) + 1e-9
    sure = top / (top + 6 * jump)
    left = np.maximum(P - jump, 0)
    r = np.minimum(np.sqrt(left / top), 1.3)
    slow = lambda x: x - uniform(x, 49)

    def together(W):
        trust = ((W * sure).sum(1) / (W.sum(1) + 1e-9)) ** 4
        W = W * sure
        W /= W.sum(1)[:, None] + 1e-9
        c = (W * r).sum(1)
        return W, c, _bridge(_filled(c, trust), kicks)
    w, c, shared = together(W)
    x, y = slow(shared).astype(np.float32), slow(r)
    beating = uniform((w * w * (y - slow(c)[:, None]) ** 2).sum(1), 85) / (uniform(x * x, 85) + 1e-9)
    _, _, shared = together(W * (np.maximum(_alike(y, x[:, None], 121), 0) ** 2 + .03))     # whatever pulses together counts most

    left *= near * fr * (h < 5.5)
    v = np.sqrt(left.sum(1))
    own = _bridge(_filled(v / (maximum(gaussian(v, 1.2), 73) + 1e-9), ((left * sure).sum(1) / (left.sum(1) + 1e-9)) ** 4), kicks)
    return shared, own, beating, (P * near).sum(1)


def _beat(c):
    """The length, in frames, after which the level comes back like itself again and again."""
    c = c - c.mean()
    A = np.fft.irfft(np.abs(np.fft.rfft(c, max(2 * len(c), 2100))) ** 2)
    return max(np.arange(18, 63, .06), key=lambda k: sum(A[int(round(k * j)) - 1:int(round(k * j)) + 2].max() for j in (1, 2, 4, 8, 16)))


def follow(m):
    """m is mono at 44.1 kHz. Arrays with a value per frame, 60 a second:
      pitch   in quarter tones above F#3
      level   how loud the lead is right now against its own last moments: 1 on top of a pulse, near 0 in the gap of a chop, moving as much as
              the sound does while a note is held. Drums and the ducking under a kick don't show
      there   0..1, slowly: how much of a lead there is
    and hit, rows of [seconds, strength]: .2-.4 where a held sound swells or changes its note, .3-1 where it is struck."""
    m = np.asarray(m, np.float32)
    n = int(len(m) / RATE * FPS)
    if n < FPS or not np.abs(m).max() > 1e-4:
        return {"pitch": np.full(n, Q / 2), "level": np.zeros(n), "there": np.zeros(n), "hit": np.zeros((0, 2))}
    clear, loud = _voices(m)
    p = _tune(clear, loud)[:n]
    clear = clear.repeat(2, 0)[:n][np.arange(n), p]
    P = np.concatenate([x ** 2 for x in spectra(m, RATE // FPS, 2048, HIGH)])[:n]
    P /= np.percentile(P[::30], 99.9) + 1e-12
    kicks, P = _kicks(P[:, 1:10]), P[:, LOW:]
    parts, margin = [], 180
    for a in range(0, n, 1800):                 # half a minute at a time
        z, e = max(a - margin, 0), min(a + 1800 + margin, n)
        parts.append([v[a - z:a - z + 1800] for v in _levels(P[z:e], PITCHES[p[z:e]], kicks[(kicks >= z) & (kicks < e)] - z)])
    shared, own, beating, loud = map(np.concatenate, zip(*parts))

    # A pulse moves all the lines or comes back with the beat. Without one it is the followed pitch's own shimmer.
    beat, x = _beat(shared), shared - uniform(shared, 49)
    again = np.max([(_alike(x, np.roll(x, k), 169) + _alike(x, np.roll(x, -k), 169)) / 2 for k in (int(round(beat * j)) for j in (1, 2, 4))], axis=0)
    pulse = gaussian(np.maximum(np.clip((.36 - beating) / .12, 0, 1), np.clip((again - .3) / .2, 0, 1)), 12)
    c = own ** .85 * (1 - pulse) + shared * pulse
    # Against the last seconds, and more against the last moment: every pulse of a run comes to the top.
    top = np.maximum(gaussian(ranked(c[::3], 61, 53).repeat(3)[:n], 18), .2)
    top = top ** .4 * np.maximum(gaussian(maximum(c, 27), 4.8), .4 * top) ** .6
    level = np.clip((c / top - .2) / .75, 0, 1)

    loud = gaussian(np.log10(loud + 1e-9), 18)
    there = np.clip((gaussian(clear, 36) - .5) / .6, 0, 1) * np.clip((loud - np.percentile(loud, 90) + 2.6) / 1.4, 0, 1)

    rise = np.zeros(n)
    rise[2:-2] = level[4:] - level[:-4]
    i = np.flatnonzero((rise > .2) & (rise == maximum(rise, 5)))
    i = i[np.diff(i, prepend=-9) > 3]
    for t in np.flatnonzero(np.abs(np.diff(p)) > 1.5):              # a new pitch without a gap is a new note too
        if level[t] > .4 and np.abs(i - t).min(initial=99) > 5:
            i = np.append(i, t)
    i = np.sort(i)
    strength = np.clip(rise[i] * 1.3, .3, 1) * pulse[i] + np.clip(rise[i] * .7, .2, .4) * (1 - pulse[i])
    return {"pitch": p.astype(float), "level": level, "there": there, "hit": np.stack([i / FPS, strength], 1)}
