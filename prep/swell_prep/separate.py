"""Whole-song separation on the CPU. The STFT and chunking match Dichroic's, https://github.com/KTibow/dichroic, MIT. OpenVINO on x86 if it's installed, ONNX Runtime everywhere else."""
import platform
import subprocess

import numpy as np

SR = 44100


def load_audio(path, sr=SR):
    """float32 [2, samples]. Anything ffmpeg reads."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(sr), "-"],
                         capture_output=True, check=True).stdout
    return np.ascontiguousarray(np.frombuffer(raw, np.float32).reshape(-1, 2).T)


def _hann(n):
    return (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n) / n)).astype(np.float32)


def stft(x, n_fft, hop):
    w, p = _hann(n_fft), n_fft // 2
    xp = np.pad(x, [(0, 0)] * (x.ndim - 1) + [(p, p)], mode="reflect")
    n = 1 + (xp.shape[-1] - n_fft) // hop
    fr = np.lib.stride_tricks.as_strided(xp, xp.shape[:-1] + (n, n_fft), xp.strides[:-1] + (xp.strides[-1] * hop, xp.strides[-1]))
    return np.fft.rfft(fr * w, axis=-1).astype(np.complex64).swapaxes(-1, -2)


def istft(z, n_fft, hop, length):
    w = _hann(n_fft)
    fr = np.fft.irfft(z.swapaxes(-1, -2), n=n_fft, axis=-1).astype(np.float32) * w
    n = fr.shape[-2]
    total = n_fft + hop * (n - 1)
    out = np.zeros(z.shape[:-2] + (total,), np.float32)
    env = np.zeros(total, np.float32)
    for i in range(n):
        out[..., i * hop:i * hop + n_fft] += fr[..., i, :]
        env[i * hop:i * hop + n_fft] += w * w
    p = n_fft // 2
    out, env = out[..., p:p + length], env[p:p + length]
    return out / np.where(env > 1e-8, env, 1.0)


def runtime_default():
    if platform.machine().lower() in ("x86_64", "amd64"):
        try:
            import openvino  # noqa: F401
            return "openvino"
        except ImportError:
            pass
    return "onnxruntime"


def _session(path, threads, runtime):
    if runtime == "openvino":
        import openvino as ov
        core = ov.Core()
        m = core.read_model(path)
        if len(m.inputs) == 1 and m.inputs[0].get_partial_shape().is_dynamic:
            m.reshape({m.inputs[0].get_any_name(): [1] + [d.get_length() for d in list(m.inputs[0].get_partial_shape())[1:]]})
        cm = core.compile_model(m, "CPU", {"INFERENCE_NUM_THREADS": threads, "PERFORMANCE_HINT": "LATENCY", "ENABLE_CPU_PINNING": False})
        req = cm.create_infer_request()
        inputs = {i.get_any_name(): [d.get_length() for d in i.get_partial_shape()] for i in m.inputs}
        names = [o.get_any_name() for o in m.outputs]
        return inputs, lambda feeds: dict(zip(names, (lambda r: [r[cm.output(n)] for n in names])(req.infer(feeds))))
    import onnxruntime as ort
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    so.inter_op_num_threads = 1
    so.enable_cpu_mem_arena = False
    s = ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])
    inputs = {i.name: i.shape for i in s.get_inputs()}
    names = [o.name for o in s.get_outputs()]
    return inputs, lambda feeds: dict(zip(names, s.run(None, feeds)))


class Core:
    """A spectrogram of the mix in, one of the vocals out. Everything else is the mix minus them."""

    def __init__(self, path, threads, runtime, layout):
        self.inputs, self.run = _session(path, threads, runtime)
        self.n_fft, self.hop = layout["n_fft"], layout["hop"]
        self.dim_f, self.dim_t, self.comp = layout["dim_f"], layout["dim_t"], layout["compensate"]
        self.chunk = self.hop * (self.dim_t - 1)
        self.inp = next(iter(self.inputs))

    def __call__(self, x):
        z = stft(x, self.n_fft, self.hop)[:, :self.dim_f]
        spec = np.stack([z.real, z.imag], 1).reshape(1, 4, self.dim_f, -1).astype(np.float32)
        y = next(iter(self.run({self.inp: spec}).values())).reshape(2, 2, self.dim_f, -1)
        full = np.zeros((2, self.n_fft // 2 + 1, y.shape[-1]), np.complex64)
        full[:, :self.dim_f] = y[:, 0] + 1j * y[:, 1]
        return istft(full, self.n_fft, self.hop, x.shape[-1]) * self.comp


def separate(x, core, sung=None):
    """[2, T] -> the vocals, [2, T]. A chunk at a time, side by side: these models were measured without overlap, and it costs double.
    sung: [(start, end)] of every word, in seconds. A chunk without any is taken to have no vocals."""
    out = np.zeros_like(x)
    for i in range(0, x.shape[-1], core.chunk):
        if sung is not None and not any(a < (i + core.chunk) / SR + 0.1 and b > i / SR - 0.1 for a, b in sung):
            continue
        # The last chunk is a whole one too, starting early: these models can make deafening noise out of a sliver of sound and then nothing.
        start = max(0, min(i, x.shape[-1] - core.chunk))
        part = x[:, start:start + core.chunk]
        n = part.shape[-1]
        if n < core.chunk:
            part = np.pad(part, ((0, 0), (0, core.chunk - n)), mode="reflect" if n > core.chunk // 2 + 1 else "constant")
        voice = core(np.ascontiguousarray(part))[:, :n]
        # Far louder than the song itself, or not a number: that isn't a voice. Music that stops just after a chunk starts can do it.
        if np.abs(voice).max() <= 2 * np.abs(part).max():
            out[:, i:start + n] = voice[:, i - start:]
    return out


def make_core(model_path, layout, threads=2, runtime=None):
    return Core(model_path, threads, runtime or runtime_default(), layout)
