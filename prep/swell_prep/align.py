"""Known lyrics + timestamped words from an ASR -> word timings for the lyrics.

Where force.py can't run, this aligns the texts instead: a global
edit-distance alignment between the lyric words and the heard words, with fuzzy word similarity, restricted by each line's
time window when the lyrics have line timing. Matched words take the ASR's time. Unheard words are spread between their
matched neighbours, in proportion to their length, and are marked `placed`.
"""
import re
import unicodedata
from difflib import SequenceMatcher


def norm(w):
    w = unicodedata.normalize("NFKC", w).lower().replace("’", "'")
    return re.sub(r"[^\w']+", "", w).replace("'", "")


def sim(a, b):
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    if a[0] != b[0] and abs(len(a) - len(b)) > 2:
        return 0.0
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def tokens(text):
    """Keeps each token's own trailing space: Lyricsfile joins them back without adding any."""
    return [m.group(0) for m in re.finditer(r"\S+\s*", text)]


def align_words(lines, heard, slack=2.5):
    """lines: [{text, t?, end?}] in seconds. heard: [{word, start, end}]. Returns lines with `words` [{text, t, end, placed}].
    With t on the lines, a word can only match heard words inside its line's window +- slack."""
    lw = []
    for li, l in enumerate(lines):
        for tok in tokens(l["text"]):
            lw.append({"line": li, "text": tok, "n": norm(tok)})
    hw = [dict(w, n=norm(w["word"])) for w in heard if norm(w["word"])]
    N, M = len(lw), len(hw)
    # Needleman-Wunsch over a band-free table in a compact form: songs are at most a few thousand words each way.
    GAP_L, GAP_H = -0.35, -0.2
    prev = [j * GAP_H for j in range(M + 1)]
    back = bytearray((N + 1) * (M + 1))
    for j in range(1, M + 1):
        back[j] = 2
    for i in range(1, N + 1):
        cur = [i * GAP_L] + [0.0] * M
        back[i * (M + 1)] = 1
        w = lw[i - 1]
        line = lines[w["line"]]
        lo, hi = None, None
        if line.get("t") is not None:
            lo = line["t"] - slack
            hi = (line.get("end") or line["t"] + 15) + slack
        for j in range(1, M + 1):
            h = hw[j - 1]
            s = -9.0
            if lo is None or lo <= h["start"] <= hi:
                r = sim(w["n"], h["n"])
                s = 1.0 if r == 1.0 else (r * 1.2 - 0.3 if r >= 0.55 else -0.8)
            best, move = prev[j - 1] + s, 0
            if prev[j] + GAP_L > best:
                best, move = prev[j] + GAP_L, 1
            if cur[j - 1] + GAP_H > best:
                best, move = cur[j - 1] + GAP_H, 2
            cur[j] = best
            back[i * (M + 1) + j] = move
        prev = cur
    i, j = N, M
    match = [None] * N
    while i > 0 or j > 0:
        m = back[i * (M + 1) + j]
        if m == 0 and i and j:
            match[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif m == 1 and i:
            i -= 1
        else:
            j -= 1
    # a pair only counts if the words really resemble each other
    for k, jm in enumerate(match):
        if jm is not None and sim(lw[k]["n"], hw[jm]["n"]) < 0.55:
            match[k] = None

    # Times, per line, with unmatched words spread between what's known.
    out = []
    k = 0
    n_match = 0
    for li, l in enumerate(lines):
        toks = []
        while k < N and lw[k]["line"] == li:
            toks.append(k)
            k += 1
        ms = [(idx, hw[match[t]]) for idx, t in enumerate(toks) if match[t] is not None]
        start = l.get("t")
        end = l.get("end")
        if start is None:
            start = ms[0][1]["start"] if ms else None
        if end is None:
            end = ms[-1][1]["end"] if ms else None
        # A couple of chance matches in a line mostly heard wrong (another language, a chopped vocal) mislead more than
        # they inform: with too few, the line is spread evenly over a sensible span instead.
        if len(ms) < max(2, 0.4 * len(toks)) and l.get("t") is not None:
            ms = []
        words = [{"text": lw[t]["text"], "t": None, "end": None, "placed": True} for t in toks]
        for idx, h in ms:
            words[idx].update(t=h["start"], end=h["end"], placed=False)
        n_match += len(ms)
        _fill(words, start, end)
        out.append(dict(l, words=words, t=words[0]["t"] if l.get("t") is None and words else l.get("t"), end=end, matched=len(ms)))
    return out, {"lyric_words": N, "matched": n_match, "heard": M}


def _fill(words, start, end):
    """Unknown words get times between the known ones around them, by length."""
    if not words:
        return
    n = len(words)
    i = 0
    while i < n:
        if words[i]["t"] is not None:
            i += 1
            continue
        j = i
        while j < n and words[j]["t"] is None:
            j += 1
        a = words[i - 1]["end"] if i > 0 else start
        b = words[j]["t"] if j < n else end
        if j >= n and a is not None and b is not None:
            b = min(b, a + 0.45 * (j - i) + 0.5)    # nothing heard after this: don't stretch to fill a long line
        if a is None and b is None:
            for w in words[i:j]:
                w["t"] = w["end"] = None
            i = j
            continue
        if a is None:
            a = b - 0.35 * (j - i)
        if b is None or b <= a:
            b = a + 0.35 * (j - i)
        lens = [max(1, len(norm(w["text"]))) for w in words[i:j]]
        tot = sum(lens)
        x = a
        for w, ln in zip(words[i:j], lens):
            d = (b - a) * ln / tot
            w["t"], w["end"] = x, x + d
            x += d
        i = j
