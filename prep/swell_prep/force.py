"""Known lyrics + Cohere's scores and the separated voice's loudness -> when each word starts and ends. Numpy only.

A line is laid out as words and gaps, each with a start and an end on a 20 ms grid. A line starts once the one before it is over, unless
overlapping is worth it, and the best layout of the whole song wins. Five things are weighed:
- the scores: how well the word's labels fit the frames it covers. A held word is often heard twice, as it starts and as it ends
- quiet: a word shouldn't lie where nobody sings, nor a gap where somebody does
- length: how long a word like this usually lasts at the song's and the line's pace
- the stamp: a line starts close to its time
- overlap: two lines are rarely sung at once, so they don't share what's sung once

scores: [frames of 80 ms, labels], each label's score less the blank's. A word's labels are columns of it, [] if it has nothing to sing.
"""
import re
import unicodedata

import numpy as np

FRAME = 0.08                                # seconds per row of scores
DT = 0.02                                   # the grid words start and end on
LONGEST = 200                               # grid steps in the longest word: 4 s
FINE = 2                                    # parts a frame is cut in, so that a quick word's labels can share one
FLOOR = -60.0                               # the worst a word's scores can count

# Weights, fitted on ten hand-timed songs and checked on others. Quiet and sung gap are per second, stamp per second off.
QUIET, SUNG_GAP, OPEN_GAP, LENGTH, STAMP = 16.0, 4.0, 2.0, 3.0, 10.0
OVERLAP = 40.0                              # what it costs a line to start before the last one is over
HELD = 4.0                                  # what it costs a word to be heard twice: where it starts, and again as a held note ends
SPREAD = 0.53                               # how far the log of a word's length strays from what's expected

# The expected log length: fitted on 70,511 words of 339 word-synced songs, none of them the test songs.
PER = dict(syllables=0.299, letters=0.446, last_but_one=0.106, comma=0.452, pace=0.679, room=0.252, always=-0.633)

AGREE = 0.33                                # of the lines, before an offset is believed
CLIP, MATCH = (-5, 12), 5.0                  # a line matches when its words, each label at its best frame, score this on average
UNSURE = 2.7                                # a line that scores less is likelier noticeably off than not: fitted on 373 lines of eleven hand-timed songs
DROP, HUSH = 10.0, 20                       # a word is over when the voice is this many dB below the word's own level for this many 10 ms
BETTER = 2.0                                # how much more a label must score, on average, for our time to replace a file's own
PLAIN = 0.3                                 # of the words must match for lyrics without times to be placed at all
BEFORE, AFTER, PER_WORD, MAX_LINE = 1.0, 1.5, 0.6, 15.0     # a line is looked for from 1 s before its stamp to 1.5 s after its likely end


def loudness(voice, rate=44100):
    """dB per 10 ms of the separated voice."""
    h = rate // 100
    n = len(voice) // h
    return 20 * np.log10(np.sqrt((voice[:n * h].reshape(n, h).astype(np.float32) ** 2).mean(1)) + 1e-7)


def _slide(x, before, after, fill, f):
    return f(np.lib.stride_tricks.sliding_window_view(np.pad(x, (before, after), constant_values=fill), before + after + 1), 1)


def _singing(db):
    """0 to 1 for each 10 ms: loud for the song, and not far below the last 0.8 s. Dips under 120 ms are filled."""
    k = np.convolve(db, np.ones(3) / 3, "same")
    x = 1 / (1 + np.exp(-np.minimum((k - (np.percentile(k, 95) - 26)) / 3, (k - (_slide(k, 80, 0, -99.0, np.max) - 14)) / 3)))
    return _slide(_slide(x, 6, 6, 0, np.max), 6, 6, 1, np.min)


def _letters(word):
    return "".join(c for c in unicodedata.normalize("NFKD", word.lower()) if c.isalnum())


def _syllables(word):
    return max(1, len(re.findall("[aeiouyæœø]+", _letters(word))))


def _lengths(words, syllables, pace, room):
    """The log of how long each word should last. pace: the song's log seconds per syllable. room: the line's, up to the next line."""
    n = len(words)
    out = np.array([PER["syllables"] * np.log(s) + PER["letters"] * np.log(max(1, len(_letters(w)))) + PER["last_but_one"] * (i == n - 2)
                    + PER["comma"] * bool(re.search(r"[,;.!?:)…]$", w.strip())) + PER["pace"] * pace + PER["room"] * room + PER["always"]
                    for i, (w, s) in enumerate(zip(words, syllables))])
    # The table is of time to the next word, which a line's last hasn't got: it goes by the others, and tends to be held.
    out[-1] = (np.median(out[:-1] - np.log(syllables[:-1])) if n > 1 else -1.0) + 0.5 * np.log(syllables[-1]) + 0.25
    return out


def _fit(rel, same, starts, longest):
    """[starts, frames + 1]: the best a word's labels, in order, can score within that many frames from each start. rel: [frames, labels].
    same: whether each label is the one before it again, when a blank must part them. Blanks score 0. The last label may come once more."""
    rel, same = np.concatenate([rel, rel[:, -1:]], 1), np.append(same, True)
    T, n = rel.shape
    g = np.zeros((T * FINE + 1, 2 * n - 1), np.float32)         # label, blank, label...
    g[:-1, ::2] = np.repeat(rel, FINE, 0) / FINE
    g[-1, ::2] = -30
    skip = np.zeros(2 * n - 1, bool)
    skip[::2] = ~same
    best = np.full((len(starts), 2 * n - 1), -1e6, np.float32)
    top = np.full(len(starts), -1e6, np.float32)
    out = np.full((len(starts), longest + 1), FLOOR, np.float32)
    for d in range(FINE * longest):
        new = best.copy()
        new[:, 1:] = np.maximum(new[:, 1:], best[:, :-1])
        new[:, 2:] = np.where(skip[2:], np.maximum(new[:, 2:], best[:, :-2]), new[:, 2:])
        if d < FINE:
            new[:, 0] = np.maximum(new[:, 0], 0)
        best = new + g[np.minimum(starts * FINE + d, T * FINE)]
        top = np.maximum(top, np.maximum(best[:, -3], best[:, -1] - HELD))
        if d % FINE == FINE - 1:
            out[:, d // FINE + 1] = top
    return np.maximum(out, FLOOR)


def _apart(fit, score):
    """The fits of a word that starts with the label the one before it ends with: they can't both be heard in one sound, so a start within one
    waits for the next. score: that label's, per frame. Between two sounds it drops to 0, or under half of both."""
    n = len(fit)
    score = np.append(score[:n], 0)
    over = np.arange(n + 1)                                     # when the sound that began before each frame is over
    a, top, low = None, 0, 0                                    # the frames where a sound starts, and is the loudest and then the quietest
    for i, x in enumerate(score):
        if a is None:
            if x > 0:
                a = top = low = i
        elif x <= 0:
            over[a + 1:i], a = i, None
        elif x > 1 and score[low] < min(score[top], x) / 2:
            over[a + 1:low], a = low, low
            top = low = i
        elif x > score[top]:
            top = low = i
        elif x < score[low]:
            low = i
    wait = over[:n] - np.arange(n)
    d = np.arange(fit.shape[1]) - wait[:, None]
    return np.where((d > 0) & (over[:n, None] < n), fit[np.minimum(over[:n, None], n - 1), np.maximum(d, 0)], FLOOR)


def _search(fits, again, frame, length, quiet, sung, first):
    """The best layout. fits: per word, from _fit. again: per word, whether it's _apart from the one before. frame: the row of fits each grid
    step is in. length: score of [word, steps long]. quiet: cost of a word up to each step. sung: cost of a gap up to each step. first: score
    of the line starting at each step.
    -> the line's score when it's over by each step, and per word: where the best one that ends at each step starts, and where it ends when
    the next one starts at each step."""
    T = len(first)
    s, d, t = np.arange(T), np.arange(LONGEST + 1), np.arange(T + 1)
    end = np.minimum(s[:, None] + d, T)
    base = np.where((s[:, None] + d <= T) & (d > 0), quiet[s][:, None] - quiet[end] - np.maximum(3 - d, 0), -1e9)
    span = np.minimum(frame[end] - frame[:T, None], fits[0].shape[1] - 1)
    start = t[:, None] - d                                      # of a word that ends at t and lasts d
    can = (start >= 0) & (start < T)
    start = np.clip(start, 0, T - 1)
    ready = -sung                                               # the best with the words so far and a gap, or none, up to each step
    starts, ends = [], []
    for w, fit in enumerate(fits):
        least = 0 if again[w + 1:w + 2] == [True] else 1        # two words can share a frame, but not one sound
        x = (ready[:T] + (first if w == 0 else 0))[:, None] + base + length[w] + fit[frame[:T, None], np.maximum(span, least)]
        x = np.where(can, x[start, d], -1e9)
        k = x.argmax(1)
        x = x[t, k]
        starts.append(t - k)
        gap = x - OPEN_GAP + sung                               # a gap opened at each step, before what it costs from there on
        gap[0] = -2e9
        most = np.maximum.accumulate(gap)
        at = np.maximum.accumulate(np.where(gap == most, t, 0))
        ends.append(np.where(x > most - sung, t, at))
        ready = np.maximum(x, most - sung)
        ready[0] = -1e9
    ends[-1] = at                                               # what's left of the line's time is always a gap
    return most - sung[-1], starts, ends


class _Line:
    """What the search needs to know of one line. words: only those with labels. t, end: the line's start and the next one's, until: when it
    has likely been sung, all in the audio's clock."""

    def __init__(self, scores, singing, words, labels, t, end, until):
        self.words = words
        self.syllables = np.array([_syllables(w) for w in words])
        self.room = float(np.log(np.clip((end - t) / max(1, self.syllables.sum()), 0.05, 3)))
        self.at = round(max(0.0, t - BEFORE) / DT)              # the song's grid step that this line's first is
        a, b = self.at * DT, min(end + 0.3, until + AFTER, len(singing) / 100 - 0.05)
        steps = int((b - a) / DT)
        self.ok = len(words) > 0 and steps >= max(10, 3 * len(words))
        if not self.ok:
            return
        self.x = a + DT * np.arange(steps + 1)
        x, frame = self.x[:-1], np.round(self.x / FRAME).astype(int)
        longest = int(LONGEST * DT / FRAME) + 1
        rel, self.frame = scores[frame[0]:frame[-1] + 1 + longest], frame - frame[0]
        rows = np.arange(self.frame[-1] + 1)
        self.fits = [_fit(rel[:, l], np.array([False] + [p == q for p, q in zip(l, l[1:])]), rows, longest) for l in labels]
        self.again = [False] + [p[-1] == q[0] for p, q in zip(labels, labels[1:])]
        self.fits = [_apart(f, rel[:, l[0]]) if again else f for f, l, again in zip(self.fits, labels, self.again)]
        k = np.minimum((x * 100).round().astype(int), len(singing) - 2)
        voice = (singing[k] + singing[k + 1]) / 2
        self.quiet = np.append(0, np.cumsum(QUIET * (1 - voice) * DT))
        self.sung = np.append(0, np.cumsum(SUNG_GAP * voice * DT * ((x >= t - 0.1) & (x < end - 0.1))))     # the next line's voice isn't this one's gap
        self.first = -STAMP * np.minimum(np.abs(x - t), 3.0)

    def place(self, pace, before):
        """Scores every layout. before: the line before it, already done."""
        u = (np.log(np.maximum(np.arange(LONGEST + 1) * DT, 0.02)) - _lengths(self.words, self.syllables, pace, self.room)[:, None]) / SPREAD
        cost = -LENGTH * 2.5 * np.log1p(u * u / 4)              # flat far out: some notes are held for long
        cost[:, 0] = -99
        first = self.first
        if before:
            k = np.clip(np.arange(len(first)) + self.at - before.at, 0, len(before.total) - 1)
            first = first + np.maximum(before.total[k], before.total[-1] - OVERLAP)
        self.total, self.starts, self.ends = _search(self.fits, self.again, self.frame, cost, self.quiet, self.sung, first)

    def settle(self, by):
        """Picks the best layout that's over by a step of the song, or the best of all if that's worth the overlap. -> the step it starts on"""
        at = int(np.clip(by - self.at, 0, len(self.total) - 1))
        if self.total[at] < self.total[-1] - OVERLAP:
            at = len(self.total) - 1
        out = []
        for a, b in zip(self.starts[::-1], self.ends[::-1]):
            e = b[at]
            at = a[e]
            out.append((at, e))
        self.a, self.b = self.x[np.array(out[::-1]).T]
        return self.at + at


def _place(lines):
    """Lays out a song's lines, twice: the first time shows the song's pace."""
    lines = [l for l in lines if l.ok]
    if not lines:
        return
    pace = np.median(np.repeat([l.room - 0.35 for l in lines], [len(l.words) for l in lines]))
    for _ in range(2):
        for l, before in zip(lines, [None] + lines):
            l.place(pace, before)
        by = np.inf
        for l in lines[::-1]:
            by = l.settle(by)
        steps = [np.log(np.maximum(np.diff(l.a), 0.05) / l.syllables[:-1]) for l in lines]
        if sum(map(len, steps)):
            pace = np.median(np.concatenate(steps))


def _path(scores, labels):
    """The frame each word starts on when the song is one path through all of its words, or None. labels: per word."""
    seq, word = [0], [-1]
    for k, l in enumerate(labels):
        for x in l:
            seq += [x, 0]
            word += [k, -1]
    seq, word = np.array(seq), np.array(word)
    S, T = len(seq), len(scores)
    if S < 3 or S // 2 > T:
        return None
    label = np.arange(S) % 2 == 1                               # the rest are blanks
    skip = np.zeros(S, bool)
    skip[3::2] = seq[3::2] != seq[1:-2:2]
    best = np.full(S, -1e9, np.float32)
    best[:2] = 0, scores[0, seq[1]]
    back = np.zeros((T, S), np.int8)
    a, b = np.full(S, -1e9, np.float32), np.full(S, -1e9, np.float32)
    for t in range(1, T):
        a[1:] = best[:-1]
        b[2:] = np.where(skip[2:], best[:-2], -1e9)
        m = np.maximum(a, best)
        back[t] = np.where(b > m, 2, a > best)
        best = np.maximum(b, m) + np.where(label, scores[t, seq], 0)
    i = S - 1 if best[-1] >= best[-2] else S - 2
    if best[i] < -5e8:
        return None
    out = [None] * len(labels)
    for t in range(T - 1, -1, -1):
        if word[i] >= 0:
            out[word[i]] = t
        i -= int(back[t, i])
    return out


def words(text):
    """Keeps each word's own trailing space: Lyricsfile joins them back without adding any. The parts of a hyphenated word are words too, as
    "I-I-I" is sung three times."""
    return [p for w in re.findall(r"\S+\s*", text) for p in re.split(r"(?<=\w-)(?=\w)", w)]


def _starts(scores, labels):
    """Seconds into the song each line starts at, found without stamps. None for a line with nothing to sing, or all None if they don't fit."""
    at = _path(scores, [l for line in labels for l in line])
    out, k = [], 0
    for line in labels:
        first = next((k + j for j, l in enumerate(line) if l), None)
        k += len(line)
        out.append(at[first] * FRAME if at and first is not None else None)
    return out


def _offset(starts, lines):
    """Seconds to add to the lyric's times to get this audio's: where most of its lines' starts agree. 0 if too few do."""
    off = np.array([a - l["t"] for a, l in zip(starts, lines) if a is not None])
    if not len(off):
        return 0.0
    mode = off[np.argmax([(np.abs(off - x) <= 0.5).sum() for x in off])]
    near = off[np.abs(off - mode) <= 0.75]
    return float(np.median(near)) if len(near) >= AGREE * len(off) else 0.0


def _fill(words, a, b):
    """Words with nothing to sing take a time between their neighbours', by length, and are marked."""
    i, n = 0, len(words)
    while i < n:
        if words[i]["t"] is not None:
            i += 1
            continue
        j = i
        while j < n and words[j]["t"] is None:
            j += 1
        lo = words[i - 1]["t"] + 0.1 if i else a
        hi = words[j]["t"] if j < n else b
        if hi <= lo:
            lo = min(lo, hi) if j < n else lo
            hi = hi if j < n else lo + 0.25 * (j - i)
        size = np.array([max(1, len(_letters(w["text"]))) for w in words[i:j]])
        for w, x in zip(words[i:j], np.cumsum(size) - size):
            w["t"] = float(lo + (hi - lo) * x / size.sum())
        i = j


class _Voice:
    """Where a voice stops. One that never drops lasts until the next word starts, or 4 s."""

    def __init__(self, db):
        self.db = np.convolve(db, np.ones(5) / 5, "same")
        self.ahead = _slide(self.db, 0, HUSH - 1, -99.0, np.max)            # the loudest of what comes next

    def end(self, t, level, sung, by):
        """When a word that started at t is over. level: how loud it is. sung: 10 ms steps into the song that it still lasts at. by: the next word.
        It lasts a frame at the least, or until the next word."""
        by = min(by, t + LONGEST * DT)
        over = np.flatnonzero(self.ahead[sung:max(sung, int(by * 100))] <= level - DROP)
        return float(max(min(t + FRAME, by), min((sung + over[0]) / 100, by) if len(over) else by))


def _ends(words, end, voice):
    """end: when the next line starts, if this one is over by then."""
    for w, by in zip(words, [x["t"] for x in words[1:]] + [end]):
        t, last, until = w["t"], w.pop("last", None), w.pop("until", None)
        if last is None:                    # nothing to sing in it, so nothing to go by
            w["end"] = max(t, min(t + 0.4, by) if w is words[-1] else by)
            continue
        a = int(t * 100)
        w["end"] = voice.end(t, np.percentile(voice.db[a:max(int(until * 100), a + 20)], 90), int(max(last, t) * 100), by)


def end_words(lines, db):
    """Gives lines whose words' starts are known, in order through the song, the words' ends. Their own level is that of their first second."""
    voice, length = _Voice(db), len(db) / 100
    starts = [t for l in lines for t in l["starts"]]
    ends = []
    for t, by in zip(starts, starts[1:] + [length]):
        by = by if by > t else t + LONGEST * DT                 # another voice's line, on top of this one
        a = int(t * 100)
        own = voice.db[a:max(int(min(by, t + 1) * 100), a + 1)]
        if not len(own):
            ends.append(by)
            continue
        level = np.percentile(own, 90)
        ends.append(voice.end(t, level, a + int((own > level - DROP).argmax()), by))
    ends = iter(ends)
    for l in lines:
        l["ends"] = [next(ends) for _ in l["starts"]]


def better(scores, labels, theirs, ours):
    """Whether a line's words are heard more clearly where ours puts them than where theirs does, going by those the two put over a second apart."""
    def heard(columns, t):
        near = scores[max(0, int((t - 0.3) / FRAME)):int((t + 0.9) / FRAME) + 1]
        return np.minimum(near[:, columns].max(0), 8).mean() if len(near) else FLOOR
    gains = [heard(l, b) - heard(l, a) for l, a, b in zip(labels, theirs, ours) if l and abs(a - b) > 1]
    return bool(gains) and float(np.mean(gains)) >= BETTER


def _lay(scores, db, texts, labels, stamps):
    """texts, labels: per line, per word. stamps: per line, its start and the next one's, in the audio's clock.
    -> per line, its words, and how well they're heard: their average score, or None with nothing to sing"""
    per = [(b[0] - a[0]) / max(1, len(ws)) for a, b, ws in zip(stamps, stamps[1:], texts)]
    per = max(PER_WORD, float(np.median(per))) if per else PER_WORD
    singing, voice = _singing(db), _Voice(db)
    sung = [[k for k, l in enumerate(ls) if l] for ls in labels]
    lines = [_Line(scores, singing, [ws[k] for k in ks], [ls[k] for k in ks], t, end, min(end, t + MAX_LINE, t + 2 + per * len(ws)))
             for ws, ls, ks, (t, end) in zip(texts, labels, sung, stamps)]
    _place(lines)
    out, heard = [], []
    for l, ws, ls, ks, (t, end) in zip(lines, texts, labels, sung, stamps):
        done = [dict(text=w, t=None, end=None, placed=True) for w in ws]
        if l.ok:
            fit = []
            for k, a, b in zip(ks, l.a, l.b):
                f = min(int(round(a / FRAME)), len(scores) - 1)
                x = scores[f:max(int(round(b / FRAME)), f + 1), ls[k]]
                fit.append(x.max(0).mean())
                done[k].update(t=float(a), last=(f + int(x[:, -1].argmax())) * FRAME, until=float(b), placed=False)
        heard.append(float(np.mean(np.clip(fit, *CLIP))) if l.ok else CLIP[0] if ks else None)
        _fill(done, t, end)
        out.append(done)
    after = len(db) / 100
    for done in [ws for ws in out if ws][::-1]:
        t = done[-1]["t"]
        _ends(done, after if after > t else t + LONGEST * DT, voice)        # else it's another voice's line, on top of this one
        after = done[0]["t"]
    return out, heard


def force_lines(scores, labels, db, lines):
    """Lyrics with line times. scores, labels: above, labels per line, per word. db: loudness(voice). lines: [{words, t, end?}], end the next
    line's t. -> the lines, each word now {text, t, end, placed}, and stats. Lines and words are in the audio's clock: offset says how far the
    lines were moved for that. placed: the word had nothing to sing, or its line no room."""
    off = _offset(_starts(scores, labels), lines)
    stamps = [(max(0.0, l["t"] + off), max(0.0, (l.get("end") or l["t"] + MAX_LINE) + off)) for l in lines]
    out, heard = _lay(scores, db, [l["words"] for l in lines], labels, stamps)
    return [dict(l, words=ws, t=t, end=end) for l, ws, (t, end) in zip(lines, out, stamps)], _stats(out, heard, offset=round(off, 3))


def force_plain(scores, labels, db, lines):
    """Lyrics without times: the starts of the lines on one path through the whole song serve as stamps. None for the lines if too little
    matches to go by."""
    starts = _starts(scores, labels)
    known = [i for i, a in enumerate(starts) if a is not None]
    if not known:
        return None, _stats([[None] * len(l["words"]) for l in lines], [])
    length = min(len(scores) * FRAME, len(db) / 100)
    # A line with nothing to sing goes between its neighbours.
    starts = np.interp(np.arange(len(starts)), known, [starts[i] for i in known])
    stamps = [(float(a), float(b)) for a, b in zip(starts, np.append(starts[1:], min(length, starts[-1] + MAX_LINE)))]
    out, heard = _lay(scores, db, [l["words"] for l in lines], labels, stamps)
    stats = _stats(out, heard)
    if stats["matched"] < PLAIN * stats["lyric_words"]:
        return None, stats
    timed, end = [], max(stamps[-1][1], out[-1][-1]["end"] if out[-1] else 0.0)
    for l, ws, (t, _) in reversed(list(zip(lines, out, stamps))):
        t = ws[0]["t"] if ws else min(t, end)
        timed.append(dict(l, words=ws, t=t, end=max(t, end)))
        end = t
    return timed[::-1], stats


def _stats(out, heard, **more):
    sung = [(ws, x) for ws, x in zip(out, heard) if x is not None]
    return dict(lyric_words=sum(map(len, out)), matched=sum(not w["placed"] for ws, x in sung if x > MATCH for w in ws),
                sung_lines=len(sung), unsure=[[round(ws[0]["t"], 2), round(ws[-1]["end"], 2)] for ws, x in sung if x < UNSURE],
                placed=sum(w["placed"] for ws in out for w in ws if w), **more)
