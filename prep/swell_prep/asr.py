"""Speech to timed words, with Redux."""
import os
import subprocess

import numpy as np

SR = 16000
WINDOW = 2000                       # mel frames in the encoder's one fixed window, 20 s


def _hz2mel(f):
    f = np.asarray(f, float)
    logstep, minlog = np.log(6.4) / 27, 1000 / (200 / 3)
    return np.where(f >= 1000, minlog + np.log(np.maximum(f, 1e-9) / 1000) / logstep, f / (200 / 3))


def _mel2hz(m):
    m = np.asarray(m, float)
    logstep, minlog = np.log(6.4) / 27, 1000 / (200 / 3)
    return np.where(m >= minlog, 1000 * np.exp(logstep * (m - minlog)), m * (200 / 3))


def _mel_filters(n_fft=512, n_mels=128):
    fft = np.linspace(0, SR / 2, n_fft // 2 + 1)
    mf = _mel2hz(np.linspace(_hz2mel(0), _hz2mel(SR / 2), n_mels + 2))
    ramps = mf[:, None] - fft[None]
    fd = np.diff(mf)
    w = np.maximum(0, np.minimum(-ramps[:-2] / fd[:-1, None], ramps[2:] / fd[1:, None]))
    return (w * (2.0 / (mf[2:] - mf[:-2]))[:, None]).astype(np.float32)


_MEL = None


def features(x):
    """Mono 16 kHz float32 -> [frames, 128] normalized log-mel, as NeMo computes it."""
    global _MEL
    if _MEL is None:
        _MEL = _mel_filters()
    n = len(x)
    x = np.concatenate([x[:1], x[1:] - 0.97 * x[:-1]])
    win = np.zeros(512, np.float32)
    win[56:456] = np.hanning(400)
    p = np.pad(x, 256)
    idx = np.arange(512)[None] + 160 * np.arange(1 + n // 160)[:, None]
    mel = np.log(np.abs(np.fft.rfft(p[idx] * win, axis=1)) ** 2 @ _MEL.T + 2 ** -24)[: n // 160]
    return ((mel - mel.mean(0)) / (mel.std(0, ddof=1) + 1e-5)).astype(np.float32)


def _sub(n):
    """Length after one subsampling stage."""
    return (n + 2 - 3) // 2 + 1


def window_inputs(feats):
    """One chunk's features padded to the fixed window, with the masks the encoder takes. Also how many of its frames are real."""
    n = feats.shape[0]
    x = np.zeros((WINDOW, 128), np.float32)
    x[:n] = feats
    a, t = n, WINDOW
    masks = {}
    for name in ("m1", "m2", "m3"):
        a, t = _sub(a), _sub(t)
        masks[name] = (np.arange(t) < a).astype(np.float32).reshape(t, 1)
    valid = masks["m3"].reshape(t)
    bias = np.where(valid[:, None] * valid[None, :] > 0, 0.0, -100.0).astype(np.float32)
    return {"features": x, **masks, "attn_bias": bias}, a


class Redux:
    """moondream/parakeet-redux on ONNX Runtime, int8, CPU. redux.py makes the model files. force.py takes it from the frames."""

    def __init__(self, threads=2, log=print):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        from . import force, redux
        d = redux.ensure(log)
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        self.session = ort.InferenceSession(os.path.join(d, redux.GRAPH), so, providers=["CPUExecutionProvider"])
        with np.load(os.path.join(d, redux.DECODER)) as z:
            weights = {k: z[k].astype(np.float32) for k in z.files}
        self.aligner = force.Aligner(weights, Tokenizer.from_file(os.path.join(d, redux.TOKENIZER)))

    def frames(self, path):
        """(encoder frames [N, 640], the time of each)."""
        from .force import FRAME, chunks
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
        audio = np.frombuffer(raw, np.float32)
        encs, times, t0 = [np.zeros((0, 640), np.float32)], [np.zeros(0)], 0.0
        for c in chunks(audio):
            if len(c) < 1600:       # a scrap at the very end: too short to normalize, and nothing's sung in it
                continue
            inputs, n = window_inputs(features(c))
            e = self.session.run(None, inputs)[0][:n]
            encs.append(e)
            times.append(t0 + FRAME * np.arange(len(e)))
            t0 += len(c) / SR
        return np.concatenate(encs), np.concatenate(times)

    def close(self):
        self.session = self.aligner = None
