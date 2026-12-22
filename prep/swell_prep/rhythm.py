"""Where a song's beats and bars are. The background's plan goes by them.

Beats and downbeats come from Beat This! (Foscarin, Schlüter, Widmer, ISMIR 2024), its small0 model as ONNX: code and weights MIT.
"""
import numpy as np

SR, HOP, FFT, MELS = 22050, 441, 1024, 128
CHUNK, EDGE = 1500, 6     # frames the model takes at once, and how many at each end it isn't sure of


def _mel_bank():
    to_mel = lambda f: np.where(f < 1000, f * 3 / 200, 15 + np.log(np.maximum(f, 1e-9) / 1000) * 27 / np.log(6.4))
    to_hz = lambda m: np.where(m < 15, m * 200 / 3, 1000 * np.exp((m - 15) * np.log(6.4) / 27))
    edges = to_hz(np.linspace(to_mel(np.float64(30)), to_mel(np.float64(11000)), MELS + 2))
    f = np.linspace(0, SR / 2, FFT // 2 + 1)[:, None]
    up, down = (f - edges[:-2]) / (edges[1:-1] - edges[:-2]), (edges[2:] - f) / (edges[2:] - edges[1:-1])
    return np.maximum(0, np.minimum(up, down)).astype(np.float32)


def _spectra(x, hop):
    """Magnitudes, a frame centred on every multiple of `hop`."""
    x = np.pad(x, FFT // 2, mode="reflect")
    window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(FFT) / FFT)).astype(np.float32)
    n = 1 + (len(x) - FFT) // hop
    frames = np.lib.stride_tricks.sliding_window_view(x, FFT)[::hop][:n]
    return np.concatenate([np.abs(np.fft.rfft(frames[i:i + 2048] * window, axis=1)).astype(np.float32) for i in range(0, n, 2048)])


def _logits(x, model, threads=2):
    import onnxruntime
    o = onnxruntime.SessionOptions()
    o.intra_op_num_threads = threads
    net = onnxruntime.InferenceSession(model, o, providers=["CPUExecutionProvider"])
    mel = np.log1p(1000 * (_spectra(x, HOP) / np.sqrt(FFT)) @ _mel_bank())
    n = len(mel)
    out = np.full((n, 2), -1000, np.float32)
    for a in range(-EDGE, n - EDGE, CHUNK - 2 * EDGE):
        a = max(-EDGE, min(a, n + EDGE - CHUNK))
        piece = np.zeros((CHUNK, MELS), np.float32)
        lo, hi = max(a, 0), min(a + CHUNK, n)
        piece[lo - a:hi - a] = mel[lo:hi]
        got = np.stack(net.run(["beat", "downbeat"], {"input_spectrogram": piece[None]}), -1)[0]
        lo, hi = max(a + EDGE, 0), min(a + CHUNK - EDGE, n)
        out[lo:hi] = got[lo - a:hi - a]
    return out


def _peaks(y, reach=3):
    pad = np.pad(y, reach, constant_values=-np.inf)
    top = np.lib.stride_tricks.sliding_window_view(pad, 2 * reach + 1).max(1)
    at = np.flatnonzero((y == top) & (y > 0))
    return at[np.r_[True, np.diff(at) > 1]] if len(at) else at


def find_beats(x, model, threads=2):
    """Beat times in seconds, and which of them start a bar."""
    return read_beats(_logits(x, model, threads))


def read_beats(y):
    at = _peaks(y[:, 0])
    if len(at) < 2:
        return np.zeros(0), []
    # The model's frames are 20 ms: read the top of the curve between them.
    a, b, c = y[np.maximum(at - 1, 0), 0], y[at, 0], y[np.minimum(at + 1, len(y) - 1), 0]
    beats = (at + np.clip(0.5 * (a - c) / np.minimum(a - 2 * b + c, -1e-6), -0.5, 0.5)) * HOP / SR
    downs = beats[sorted({int(np.argmin(np.abs(at - d))) for d in _peaks(y[:, 1]) if np.min(np.abs(at - d)) <= 3})]
    beats = one_tempo(beats, downs)
    return beats, [int(i) for i in np.flatnonzero(np.isin(beats, downs))]


def one_tempo(beats, downs):
    """The model may count a song's half-time verse at 80 and its drop at 160. Count all of it at the one between 75 and 150."""
    gap = np.median(np.diff(beats))
    while gap > 0.8:
        gap /= 2
    while gap < 0.4:
        gap *= 2
    out, skip = [], False
    for i, t in enumerate(beats):
        near = np.diff(beats[max(0, i - 3):i + 4])
        if len(near) and np.median(near) < gap * 0.7:            # twice too fast: every other beat, from the bar's first
            if len(out) and t - out[-1] < gap * 0.7 and not (t in downs and t - out[-1] < gap * 0.3):
                continue
            # The one after is the better place to count from if that's where bars start.
            ahead = beats[i:i + 9]
            even, odd = np.isin(ahead[::2], downs).sum(), np.isin(ahead[1::2], downs).sum()
            if odd > even and i + 1 < len(beats) and (not out or t - out[-1] < gap * 1.3):
                continue
        elif len(out) and t - out[-1] < gap * 0.35:              # a stray
            continue
        if len(out):
            n = int(round((t - out[-1]) / gap))
            if n in (2, 4) and abs((t - out[-1]) / gap - n) < 0.25 * n:   # twice too slow: the beats between
                out += list(np.linspace(out[-1], t, n + 1)[1:-1])
        out.append(t)
    return np.array(out)


def rhythm(mix, model, threads=2):
    """The sidecar's rhythm, or None for a song without a beat. mix is mono at SR."""
    beats, downs = find_beats(mix, model, threads)
    if len(beats) < 9:
        return None
    return {"beats": [round(t * 1000) for t in beats], "downbeats": downs}
