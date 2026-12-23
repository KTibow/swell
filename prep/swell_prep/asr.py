"""Known lyrics and a song's voice to word scores, with Cohere Transcribe 2.0 Nano."""
import json
import os
import re
import subprocess
import unicodedata

import numpy as np

from . import cohere

SR, HOP, SUB = 16000, 160, 8
FRAME = HOP * SUB / SR                  # 0.08 s
CONTEXT, STEP = 30, 320                 # frames heard on each side and thrown away, frames kept: 2.4 s and 25.6 s
WINDOW = STEP + 2 * CONTEXT             # 30.4 s, always this long, so every run is the same size and only a song shorter than this is padded
BLANK = "▁"


def _filters(n=128):
    """Slaney mel filters."""
    step = np.log(6.4) / 27
    top = 15 + np.log(8) / step
    m = np.linspace(0, top, n + 2)
    hz = np.where(m >= 15, 1000 * np.exp(step * (m - 15)), m * 200 / 3)
    f = np.linspace(0, SR / 2, 257)
    up, down = (f - hz[:-2, None]) / np.diff(hz)[:-1, None], (hz[2:, None] - f) / np.diff(hz)[1:, None]
    return (np.maximum(0, np.minimum(up, down)) * (2 / (hz[2:] - hz[:-2]))[:, None]).astype(np.float32)


MEL = _filters()
HANN = np.pad(np.hanning(400), 56).astype(np.float32)


def features(x):
    """[frames of 10 ms, 128], normalized over the window: what NeMo computes."""
    n = len(x) // HOP
    x = np.pad(np.concatenate([x[:1], x[1:] - 0.97 * x[:-1]]), 256)
    f = np.lib.stride_tricks.sliding_window_view(x, 512)[::HOP][:n]
    mel = np.log(np.abs(np.fft.rfft(f * HANN, axis=1)).astype(np.float32) ** 2 @ MEL.T + 2.0 ** -24)
    return ((mel - mel.mean(0)) / (mel.std(0, ddof=1) + 1e-5)).astype(np.float32)


# The labels keep these two Greek letters in parts.
APART = {0x390: "\u03b9\u0308\u0301", 0x3b0: "\u03c5\u0308\u0301"}


def spell(s):
    """A word as the labels spell it: lowercase, no punctuation or symbols, a point only inside a number."""
    s = unicodedata.normalize("NFKC", s).lower().replace("ß", "ss").replace("ς", "σ")
    s = re.sub(r"[\s\x1c-\x1f–—]+", " ", s.replace("&", " and "))
    digit = lambda i: 0 <= i < len(s) and unicodedata.category(s[i]) in ("Nd", "No")
    out = []
    for i, c in enumerate(s):
        if c in ".\u066b" and digit(i - 1) and digit(i + 1):
            out.append(".")
        elif c == " " or unicodedata.category(c)[0] not in "CPS":
            out.append(c)
    return unicodedata.normalize("NFKC", "".join(out)).strip().translate(APART)


class Tokenizer:
    """tokenizer.json's byte-pair merges. Agrees with the tokenizers package."""

    def __init__(self, path):
        with open(path, encoding="utf-8") as f:
            m = json.load(f)["model"]
        self.vocab = m["vocab"]
        self.rank = {tuple(p): i for i, p in enumerate(m["merges"])}
        self.memo = {}

    def encode(self, word):
        s = spell(word)
        if s not in self.memo:
            self.memo[s] = self._merge(BLANK + s.replace(" ", BLANK)) if s else []
        return self.memo[s]

    def _merge(self, s):
        p = [x for c in s for x in ([c] if c in self.vocab else [f"<0x{b:02X}>" for b in c.encode()])]
        while len(p) > 1:
            r, i = min((self.rank.get(q, 1 << 30), i) for i, q in enumerate(zip(p, p[1:])))
            if r == 1 << 30:
                break
            p[i:i + 2] = [p[i] + p[i + 1]]
        return [self.vocab[x] for x in p]


class Cohere:
    """Word scores for known lyrics, on ONNX Runtime, CPU. cohere.py gets the model, and force.py takes it from the scores."""

    def __init__(self, threads=2, log=print):
        import onnxruntime as ort
        d = cohere.ensure(log)
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        so.enable_cpu_mem_arena = False
        so.add_session_config_entry("session.disable_prepacking", "1")
        self.session = ort.InferenceSession(os.path.join(d, cohere.GRAPH), so, providers=["CPUExecutionProvider"])
        self.tokenizer = Tokenizer(os.path.join(d, cohere.TOKENIZER))
        self.blank = self.tokenizer.vocab[BLANK]

    def labels(self, word):
        return [i for i in self.tokenizer.encode(word) if i != self.blank]

    def scores(self, path, used):
        """The song at path as [frames of 80 ms, len(used)]: how much likelier each of those labels is than no word, as a log. Only a difference
        between labels means anything here: one that's never sung (8834) always takes the whole softmax."""
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
        audio = np.frombuffer(raw, np.float32)
        n = max(1, -(-len(audio) // (HOP * SUB)))
        audio = np.pad(audio, (0, max(n, WINDOW) * HOP * SUB - len(audio)))
        out, at = [], 0
        while at < n:       # windows at the song's ends keep what the others throw away
            lo = max(0, min(at - CONTEXT, n - WINDOW))
            to = n if lo + WINDOW >= n else lo + WINDOW - CONTEXT
            v = self.session.run([cohere.WORDS], {"input_features": features(audio[lo * HOP * SUB:(lo + WINDOW) * HOP * SUB])[None]})[0][0, at - lo:to - lo].astype(np.float32)
            out.append(v[:, used] - v[:, [self.blank]])
            at = to
        return np.concatenate(out)

    def close(self):
        self.session = None
