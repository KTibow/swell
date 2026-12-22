"""Separation models (Dichroic's) and the beat model, on Hugging Face, each pinned to one commit and checked against a SHA-256. MIT."""
import hashlib
import os
import urllib.request

from .paths import cache_dir

# All of them take a spectrogram of the mix and give one of the vocals. dim_f and dim_t are its bins and frames, and compensate is what
# the output is multiplied by: the config.json beside each model has them.
MODELS = {
    "HTD_11k": {
        "revision": "4ad2d022e9d6d8e06b99c9c7076d4495debb1c47",
        "sha256": "dc60fc212d2ccc0d086113f8daaa306c726816d7c41f8c95eb15c130dfecabd4",
        "layout": {"n_fft": 4096, "hop": 1024, "dim_f": 1024, "dim_t": 336, "compensate": 1.0},
    },
    # Voc_FT itself, not a cut-down one.
    "Voc_FT_litert": {
        "revision": "c6f6b730662e6e778abcd6a1393ded7cd4065429",
        "sha256": "acdd9107900e7320d485796f03b3374f42d8afd6077595233b41d38a7684260e",
        "layout": {"n_fft": 7680, "hop": 1024, "dim_f": 3072, "dim_t": 512, "compensate": 1.021},
    },
}
# The beats: Beat This! (small0) by CPJKU, code and weights MIT, as someone else's ONNX export: its numbers match our own export's.
MODELS["BeatThis_small0"] = {
    "repo": "jenila-ai/beat-this-small0-onnx",
    "revision": "a1e1e4a99a55e167f4a7dc2df254ae404c2729ec",
    "sha256": "1dbbac9e2410debf083d4002f2c2b12b61a42b3cde9b0f6fb27cc9e1b61e7517",
    "file": "beat_this_small0.onnx",
    "layout": None,
}


def _open(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "swell-prep"}), timeout=60)


def download(url, sha256, path):
    """All of it or nothing: what's at `path` afterwards has that checksum."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    h, tmp = hashlib.sha256(), path + ".part"
    with _open(url) as r, open(tmp, "wb") as out:
        while b := r.read(1 << 20):
            h.update(b)
            out.write(b)
    if h.hexdigest() != sha256:
        os.unlink(tmp)
        raise RuntimeError(f"{os.path.basename(path)}: checksum mismatch")
    os.replace(tmp, path)


def fetch(name, log=print):
    """Path of the verified .onnx, and its layout. Downloads once, and after that needs no network."""
    m = MODELS[name]
    path = cache_dir("models", f"{name}-{m['sha256'][:16]}.onnx")
    if not os.path.exists(path):
        log(f"model {name}: downloading")
        download(f"https://huggingface.co/{m.get('repo', f'KTibow/{name}')}/resolve/{m['revision']}/{m.get('file', 'model_fp16.onnx')}", m["sha256"], path)
    return path, m["layout"]
