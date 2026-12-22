"""Known lyrics + Redux's encoder frames -> word timings: forced alignment, a Viterbi over the TDT lattice with the decoder fed the lyrics.

Numpy only, from frames and the model's decoder and joint weights. align.py is still what runs when this can't: lyrics in a script Redux
has no tokens for, or plain lyrics it hears too little of to find the lines.
"""
import re
import unicodedata

import numpy as np

from . import align

FRAME = 0.08                    # seconds per encoder frame
PAD, MAX_LINE, FILL, FILL_K, MIN_GAP = 0.5, 15.0, 0.6, 1.0, 2       # window rules, frames between word starts
MIN_MATCH, CLUSTER, MIN_AGREE, MIN_JUDGE = 6, 0.75, 0.5, 15         # when a song's offset can be trusted
MAX_CELLS = 120000              # frames x tokens of one Viterbi, about 5M flops each: a longer run of unheard lines splits
MIN_VOICED = 0.5                # below this share of a song's words in the vocabulary, this isn't the song's language
MIN_ANCHORS = 0.1               # plain lyrics: below this share of lines heard, or two lines, nothing says where the lines go


def _sig(x):
    return 1.0 / (1.0 + np.exp(-x))


def _clean(s):
    """A word as the vocabulary spells it. Brackets are stripped by the caller."""
    s = unicodedata.normalize("NFC", s)
    s = re.sub(r"[’‘´`′]", "'", s)
    s = re.sub(r"[–—]", " ", s.replace(";", ","))
    s = s.replace("&", " and ")
    return re.sub(r"\s+", " ", re.sub(r"[\"“”«»„‚‹›*♪♫]", "", s)).strip()


class Aligner:
    """weights: the prediction LSTM and joint as numpy, named as below. tokenizer: tokenizers.Tokenizer."""

    def __init__(self, weights, tokenizer, blank=8192, durations=(0, 1, 2, 3, 4)):
        self.w, self.tok, self.blank, self.durs = weights, tokenizer, blank, list(durations)
        self.V = blank + 1
        self.hidden = weights["dec_proj_w"].shape[1]
        self._pieces = {}

    def piece(self, i):
        if i not in self._pieces:
            self._pieces[i] = self.tok.id_to_token(i)
        return self._pieces[i]

    def _step(self, tok, state):
        w, H = self.w, self.hidden
        x = w["embedding"][tok]
        h, c = state if state else ([np.zeros(H, np.float32)] * 2, [np.zeros(H, np.float32)] * 2)
        nh, nc = [], []
        for l in range(2):
            g = w[f"w_ih{l}"] @ x + w[f"b_ih{l}"] + w[f"w_hh{l}"] @ h[l] + w[f"b_hh{l}"]
            i, f, gg, o = g[:H], g[H:2 * H], g[2 * H:3 * H], g[3 * H:]
            cl = _sig(f) * c[l] + _sig(i) * np.tanh(gg)
            hl = _sig(o) * np.tanh(cl)
            nh.append(hl)
            nc.append(cl)
            x = hl
        return w["dec_proj_w"] @ x + w["dec_proj_b"], (nh, nc)

    def greedy(self, enc):
        """Plain TDT decode: [(token, frame)]."""
        W, B = self.w["joint_w"], self.w["joint_b"]
        g, state = self._step(self.blank, None)
        out, t, sym = [], 0, 0
        while t < len(enc):
            lg = W @ np.maximum(enc[t] + g, 0) + B
            tok, dur = int(lg[: self.V].argmax()), self.durs[int(lg[self.V:].argmax())]
            if tok != self.blank:
                out.append((tok, t))
                g, state = self._step(tok, state)
            elif dur == 0:
                dur = 1
            if dur == 0:
                sym += 1
                if sym >= 10:
                    t, sym = t + 1, 0
            else:
                t, sym = t + dur, 0
        return out

    def viterbi(self, enc, ids):
        """(frame each token is emitted on, path log-prob) or None."""
        w = self.w
        gs, state = [], None
        for tok in [self.blank] + ids:
            g, state = self._step(tok, state)
            gs.append(g)
        g = np.stack(gs).astype(np.float32)
        T, U = len(enc), len(ids)
        emit = np.zeros((T, U), np.float32)
        blank = np.zeros((T, U + 1), np.float32)
        ld = np.zeros((T, U + 1, len(self.durs)), np.float32)
        step = max(1, 4096 // (U + 1))
        for a in range(0, T, step):
            z = np.maximum(enc[a:a + step, None, :] + g[None], 0).reshape(-1, self.hidden) @ w["joint_w"].T + w["joint_b"]
            z = z.reshape(-1, U + 1, z.shape[-1])
            v = z[..., : self.V]
            m = v.max(-1, keepdims=True)
            lse = m[..., 0] + np.log(np.exp(v - m).sum(-1))
            emit[a:a + step] = np.take_along_axis(v[:, :U], np.array(ids)[None, :, None], 2)[..., 0] - lse[:, :U]
            blank[a:a + step] = v[..., self.blank] - lse
            d = z[..., self.V:]
            d = d - d.max(-1, keepdims=True)
            ld[a:a + step] = d - np.log(np.exp(d).sum(-1, keepdims=True))
        word_end = [u + 1 < U and self.piece(ids[u + 1]).startswith("▁") for u in range(U)]
        NEG = -1e9
        best = np.full((T + 1, U + 1), NEG)
        best[0, 0] = 0
        back = {}
        for t in range(T):
            for u in range(U + 1):
                s = best[t, u]
                if s <= NEG / 2:
                    continue
                for k, dur in enumerate(self.durs):
                    if t + dur > T:
                        continue
                    if u < U and not (word_end[u] and dur < MIN_GAP):
                        v = s + emit[t, u] + ld[t, u, k]
                        if v > best[t + dur, u + 1]:
                            best[t + dur, u + 1] = v
                            back[(t + dur, u + 1)] = (t, u, True)
                    if dur > 0:
                        v = s + blank[t, u] + ld[t, u, k]
                        if v > best[t + dur, u]:
                            best[t + dur, u] = v
                            back[(t + dur, u)] = (t, u, False)
        if best[T, U] <= NEG / 2:
            return None
        frames, cur = [0] * U, (T, U)
        while cur != (0, 0):
            t, u, tk = back[cur]
            if tk:
                frames[u] = t
            cur = (t, u)
        return frames, float(best[T, U])

    def pieces(self, text):
        """Each of a line's words, its trailing space kept since Lyricsfile joins them back, with the tokens that voice it. None: it can't
        be voiced: only punctuation, or a script the vocabulary hasn't got."""
        out = []
        for w in align.tokens(text):
            t = _clean(re.sub(r"[()\[\]{}]", " ", w))
            ids = self.tok.encode(t).ids if t and align.norm(t) else []
            out.append((w, ids if ids and 0 not in ids else None))
        return out

    def heard(self, enc, times):
        """The greedy transcript as words, in the shape align.align_words takes."""
        out = []
        for i, f in self.greedy(enc):
            p, t = self.piece(i), float(times[f])
            if p.startswith("▁") or not out:
                out.append({"word": p.lstrip("▁"), "start": t, "end": t + 0.16})
            else:
                out[-1]["word"] += p
                out[-1]["end"] = t + 0.16
        for a, b in zip(out, out[1:]):
            a["end"] = min(a["end"], b["start"])
        return [w for w in out if align.norm(w["word"])]


def _span(al, enc, times, pieces, a, b):
    """One Viterbi over the frames in [a, b). Words it can't time, or all of them if it fails, stay without a time."""
    words = [{"text": w, "t": None, "end": None, "placed": True} for w, _ in pieces]
    sel = np.where((times >= a) & (times < b))[0]
    ids = [i for _, x in pieces if x for i in x]
    if len(sel) < 2 or not ids:
        return words
    r = al.viterbi(enc[sel], ids)
    if r is None:
        return words
    frames, k = r[0], 0
    for w, (_, x) in zip(words, pieces):
        if x:
            at = lambda f: float(times[sel[min(f, len(sel) - 1)]])
            # A token is emitted about a frame after it starts: median +0.06 s on lrclib's word syncs, and taking it off helped on hand timing.
            w.update(t=max(0.0, at(frames[k]) - FRAME), last=at(frames[k + len(x) - 1]), placed=False)
            k += len(x)
    return words


def _fill_gaps(words, a, b):
    """Words without a time take one between their neighbours, by length, and stay marked."""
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
        if hi is None or hi <= lo:
            hi = lo + 0.25 * (j - i)
        lens = [max(1, len(align.norm(w["text"]))) for w in words[i:j]]
        x = lo
        for w, ln in zip(words[i:j], lens):
            w["t"] = x
            x += (hi - lo) * ln / sum(lens)
        i = j


def _ends(words, end):
    """A word lasts until the next one starts, which suits a held note. The line's last has only its last token to go by."""
    for i, w in enumerate(words):
        last = w.pop("last", w["t"])
        if i + 1 < len(words):
            w["end"] = words[i + 1]["t"]
        else:
            w["end"] = max(last + 0.32, w["t"] + 0.4)
            if end is not None and end > w["t"]:
                w["end"] = min(w["end"], end)


def estimate_offset(lines, heard):
    """Seconds to add to line times to get this audio's time: the densest cluster of heard-first-word minus line stamp, 0 if nothing agrees."""
    ref = [(n, l["t"] if i == 0 else None) for l in lines for i, n in enumerate(align.norm(x) for x in align.tokens(l["text"])) if n]
    hyp = [(align.norm(w["word"]), w["start"]) for w in heard]
    if not ref or not hyp:
        return 0.0
    r, h = [x for x, _ in ref], [x for x, _ in hyp]
    D = np.zeros((len(r) + 1, len(h) + 1), np.int32)
    D[:, 0], D[0, :] = np.arange(len(r) + 1), np.arange(len(h) + 1)
    for i in range(1, len(r) + 1):
        row, prev, x = D[i], D[i - 1], r[i - 1]
        for j in range(1, len(h) + 1):
            row[j] = min(prev[j - 1] + (x != h[j - 1]), prev[j] + 1, row[j - 1] + 1)
    d, i, j = [], len(r), len(h)
    while i > 0 and j > 0:
        if D[i, j] == D[i - 1, j - 1] + (r[i - 1] != h[j - 1]):
            if r[i - 1] == h[j - 1] and ref[i - 1][1] is not None:
                d.append(hyp[j - 1][1] - ref[i - 1][1])
            i, j = i - 1, j - 1
        elif D[i, j] == D[i - 1, j] + 1:
            i -= 1
        else:
            j -= 1
    d = np.array(d)
    if len(d) < MIN_MATCH:
        return 0.0
    mode = d[np.argmax([(np.abs(d - x) <= 0.5).sum() for x in d])]
    agree = d[np.abs(d - mode) <= CLUSTER]
    if len(agree) < MIN_AGREE * len(d) and len(d) < MIN_JUDGE:
        return 0.0
    return float(np.median(agree))


def chunks(audio, sr=16000, max_s=19.95):
    """Windows for the encoder, cut at the quietest 20 ms in each one's last 3 s. A line can span two: the Viterbi runs on joined frames."""
    out, i, W = [], 0, int(max_s * sr)
    while len(audio) - i > W:
        seg = audio[i + W - 3 * sr: i + W]
        cut = i + W - 3 * sr + int(np.convolve(seg ** 2, np.ones(320), "valid").argmin()) + 160
        out.append(audio[i:cut])
        i = cut
    out.append(audio[i:])
    return out


def _voiced(al, pieces):
    words = [p for ps in pieces for p in ps]
    return sum(1 for _, x in words if x) / max(1, len(words))


def force_lines(al, enc, times, lines, heard):
    """Line-synced lyrics, as prep.parse_lrc gives them: a Viterbi per line in its window. Times come back in the lyrics' own clock. None if
    the lyrics aren't in the vocabulary."""
    pieces = [al.pieces(l["text"]) for l in lines]
    if _voiced(al, pieces) < MIN_VOICED:
        return None
    off = estimate_offset(lines, heard)
    spw = [(b["t"] - a["t"]) / max(1, len(ps)) for a, b, ps in zip(lines, lines[1:], pieces)]
    fill = max(FILL, FILL_K * float(np.median(spw))) if spw else FILL
    out = []
    for l, ps in zip(lines, pieces):
        st, nxt = l["t"], l.get("end") or l["t"] + MAX_LINE
        end = min(nxt, st + MAX_LINE, st + 2.0 + fill * len(ps))
        words = _span(al, enc, times, ps, st + off - PAD, end + off)
        for w in words:
            if w["t"] is not None:
                w["t"] -= off
                w["last"] -= off
        _fill_gaps(words, st, end)
        _ends(words, nxt)
        out.append(dict(l, words=words))
    matched = align.align_words([dict(l, t=l["t"] + off, end=None if l.get("end") is None else l["end"] + off) for l in lines], heard)[1]
    placed = sum(w["placed"] for l in out for w in l["words"])
    return out, {"lyric_words": matched["lyric_words"], "matched": matched["matched"], "heard": matched["heard"], "placed": placed, "offset": round(off, 3)}


def _joint(al, enc, times, run, a, b, out):
    """Unheard lines [(line index, pieces)] in the gap their neighbours leave them, as one path."""
    ids = sum(len(x) for _, ps in run for _, x in ps if x)
    T = int(((times >= a) & (times < b)).sum())
    if T * ids > MAX_CELLS and len(run) > 1:
        n = [max(1, len(ps)) for _, ps in run]
        cut = len(run) // 2
        c = a + (b - a) * sum(n[:cut]) / sum(n)
        _joint(al, enc, times, run[:cut], a, c, out)
        _joint(al, enc, times, run[cut:], c, b, out)
        return
    words = _span(al, enc, times, [p for _, ps in run for p in ps], a, b)
    k = 0
    for li, ps in run:
        out[li] = words[k:k + len(ps)]
        k += len(ps)


def force_plain(al, enc, times, texts, heard):
    """Plain lyrics: the greedy transcript anchors the lines it heard, each is forced in a window around its heard words, and each run of
    the rest is forced together in the gap left. None if too few lines were heard to go on, or they aren't in the vocabulary."""
    dur = float(times[-1]) + FRAME if len(times) else 0.0
    pieces = [al.pieces(t) for t in texts]
    if _voiced(al, pieces) < MIN_VOICED:
        return None
    rough, st = align.align_words([{"text": t} for t in texts], heard)
    steps = []
    for l in rough:
        ms = [w["t"] for w in l["words"] if not w["placed"]]
        steps += [b - a for a, b in zip(ms, ms[1:]) if b - a < 3]
    pace = float(np.median(steps)) if steps else 0.45
    found = {}
    for i, l in enumerate(rough):
        n = len(l["words"])
        idx = [k for k, w in enumerate(l["words"]) if not w["placed"]]
        if len(idx) >= max(2, 0.4 * n) or (n and n <= 2 and len(idx) == n):
            ws = l["words"]
            found[i] = (ws[idx[0]]["t"] - idx[0] * pace * 2 - 1.0, ws[idx[-1]]["t"] + (n - 1 - idx[-1]) * pace * 2 + 1.5, ws[idx[0]]["t"])
    keep, last = [], -1.0
    for i in sorted(found):        # a line heard before the one above it was a chance match
        if found[i][2] > last:
            keep.append(i)
            last = found[i][2]
    if len(keep) < max(2, MIN_ANCHORS * len(texts)):
        return None
    out = [None] * len(texts)
    prev = 0.0
    for k, i in enumerate(keep):
        lo, hi, _ = found[i]
        nxt = found[keep[k + 1]][2] if k + 1 < len(keep) else dur
        words = _span(al, enc, times, pieces[i], max(lo, prev), min(hi, nxt))
        if any(w["t"] is not None for w in words):
            out[i] = words
            prev = max(w["t"] for w in words if w["t"] is not None)
    i, N = 0, len(texts)
    while i < N:
        if out[i] is not None:
            i += 1
            continue
        j = i
        while j < N and out[j] is None:
            j += 1
        before = next((max(w.get("last") or w["t"] for w in out[k] if w["t"] is not None) + 0.1 for k in range(i - 1, -1, -1) if out[k]), None)
        after = next((min(w["t"] for w in out[k] if w["t"] is not None) for k in range(j, N) if out[k]), None)
        reach = 2 * sum(len(pieces[k]) for k in range(i, j)) * pace + 5      # a run at the song's edge has only one neighbour
        a = before if before is not None else max(0.0, (after if after is not None else reach) - reach)
        b = after if after is not None else min(dur, a + reach)
        _joint(al, enc, times, [(k, pieces[k]) for k in range(i, j)], a, b, out)
        i = j
    res, floor = [], 0.0
    for i, words in enumerate(out):
        nxt = next((w["t"] for ws in out[i + 1:] for w in ws if w["t"] is not None), None)
        _fill_gaps(words, floor, nxt if nxt is not None else floor + 0.45 * len(words))
        end = nxt if nxt is not None else words[-1]["t"] + 1.0
        _ends(words, end)
        floor = words[-1]["t"] + 0.1
        res.append({"text": texts[i], "t": words[0]["t"], "end": end, "words": words})
    placed = sum(w["placed"] for l in res for w in l["words"])
    return res, {"lyric_words": st["lyric_words"], "matched": st["matched"], "heard": st["heard"], "placed": placed, "anchors": len(keep)}
