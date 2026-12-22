"""What the background's analysis measures with: spectra, and filters that do what scipy.ndimage's do, along the first axis, so prep
doesn't need scipy."""
import numpy as np

RATE = 44100


def spectra(m, hop, size, bins=None):
    """Magnitudes, a few thousand frames at a time, so a long song doesn't need them all in memory."""
    m = np.pad(m, (size // 2, size))
    window = np.hanning(size).astype(np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(m, size)[:(len(m) - size) // hop * hop:hop]
    for i in range(0, len(frames), 2000):
        yield np.abs(np.fft.rfft(frames[i:i + 2000] * window, axis=1)).astype(np.float32)[:, :bins]


def _windows(x, size, origin=0):
    """What each sample sees: size values around it, the ends mirrored. View: x's shape, then the window."""
    before = size // 2 + origin
    n, pad = len(x), max(before, size)
    i = np.arange(-pad, n + pad) % (2 * n)
    x = x[np.minimum(i, 2 * n - 1 - i)]
    return np.lib.stride_tricks.sliding_window_view(x, size, axis=0)[pad - before:][:n]


def uniform(x, size):
    before, n = size // 2, len(x)
    i = np.arange(-before - 1, n + size - before - 1) % (2 * n)
    total = np.cumsum(x[np.minimum(i, 2 * n - 1 - i)], axis=0, dtype=np.float64)
    return ((total[size:] - total[:-size]) / size).astype(x.dtype if x.dtype.kind == "f" else np.float64)


def gaussian(x, sigma):
    n = int(4 * sigma + 0.5)
    k = np.exp(-0.5 * (np.arange(-n, n + 1) / sigma) ** 2)
    k /= k.sum()
    if x.ndim == 1:
        return _windows(x, 2 * n + 1) @ k
    i = np.arange(-n, len(x) + n) % (2 * len(x))
    y = x[np.minimum(i, 2 * len(x) - 1 - i)]
    out = y[n:n + len(x)] * k[n].astype(x.dtype)
    for j in range(n):
        out += (y[j:j + len(x)] + y[2 * n - j:][:len(x)]) * k[j].astype(x.dtype)
    return out


def maximum(x, size, origin=0):
    before, n, pad = size // 2 + origin, len(x), max(size // 2 + origin, size)
    i = np.arange(-pad, n + pad) % (2 * n)
    y, wide = x[np.minimum(i, 2 * n - 1 - i)][pad - before:][:n + size - 1], 1
    while wide * 2 <= size:                  # of 2, of 4, of 8 ...
        y, wide = np.maximum(y[:-wide], y[wide:]), wide * 2
    return np.maximum(y[:n], y[size - wide:][:n])


def ranked(x, size, k):
    """The k-th smallest of each window."""
    out = np.empty_like(x)
    seen = _windows(x, size)
    for i in range(0, len(x), 4096):
        out[i:i + 4096] = np.partition(seen[i:i + 4096], k, axis=-1)[..., k]
    return out


def median(x, size):
    return ranked(x, size, size // 2)
