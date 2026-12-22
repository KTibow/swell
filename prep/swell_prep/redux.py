"""moondream/parakeet-redux (CC BY 4.0) as files ONNX Runtime can run, made once on this computer.

Its encoder weights are ternary: each is -1, 0 or 1 times a scale. ONNX Runtime has no kernel for that, so they're turned into int8. The
download is 178 MB and what stays is about 700 MB, which is the cost of running on a plain runtime. The graph is written by hand, since
it's a few dozen lines against the `onnx` package and its protobuf, and only this needs them.

A build that's killed leaves a temp directory and no result: the finished directory only appears, by rename, once everything's on disk.
"""
import fcntl
import hashlib
import json
import mmap
import os
import shutil
import struct
import tempfile
import urllib.request

import numpy as np

from .paths import cache_dir

REPO = "moondream/parakeet-redux"
REVISION = "2bf128600aac4b16946f7ed8372e56117fe5e23b"
FILES = {"model.safetensors": "78ec25733ee0d0c1586d1346fc86db9d0c2e436e3a8ab1d32a82d1bb8f848d21",
         "ternary.json": "1221c6d3ce901ffe09c089da758a8db8b76189f80cff41c5afc244fc61e2051d",
         "tokenizer.json": "bd321b096832a3f270bd3b2a88823957920f1a5c5ada71114a26ea729d0cbe91"}
BUILD = f"{REVISION[:12]}-int8-1"       # the last number moves when what the build writes changes
GRAPH, DATA, DECODER, TOKENIZER = "encoder.onnx", "encoder.data", "decoder.npz", "tokenizer.json"
# 7 bits, not 8. Nearly every ternary weight is near full scale, and on AVX2 without VNNI, ONNX Runtime's U8S8 kernels saturate 16-bit
# sums on that: the frames came out uncorrelated with the real ones (0.12), and 0.995 at 7 bits.
QMAX = 63
T, L1, L2, L3 = 2000, 1000, 500, 250    # one fixed 20 s window: mel frames, then each subsampling stage
LAYERS, D, HEADS, HD = 24, 1024, 8, 128


def _varint(n):
    out = bytearray()
    while n > 127:
        out.append(n & 127 | 128)
        n >>= 7
    out.append(n)
    return bytes(out)


def _f(field, v):
    """One protobuf field: an int as a varint, bytes or a str by length, a float as fixed32."""
    if isinstance(v, int):
        return _varint(field << 3) + _varint(v)
    if isinstance(v, float):
        return _varint(field << 3 | 5) + struct.pack("<f", v)
    v = v.encode() if isinstance(v, str) else v
    return _varint(field << 3 | 2) + _varint(len(v)) + v


FLOAT, INT8, INT64 = 1, 3, 7
_TYPES = {np.dtype("float32"): FLOAT, np.dtype("int8"): INT8, np.dtype("int64"): INT64}


def _value_info(name, dims):
    shape = b"".join(_f(1, _f(1, d)) for d in dims)
    return _f(1, name) + _f(2, _f(1, _f(1, FLOAT) + _f(2, shape)))


class _Graph:
    """Just enough ONNX: nodes, initializers (big ones in a side file), and a model around them."""

    def __init__(self, data_path):
        self.data = open(data_path, "wb")
        self.nodes, self.inits, self.seen, self.n = [], [], set(), 0

    def tmp(self):
        self.n += 1
        return f"t{self.n}"

    def init(self, name, arr):
        if name in self.seen:
            return name
        self.seen.add(name)
        arr = np.asarray(arr)
        head = b"".join(_f(1, int(d)) for d in arr.shape) + _f(2, _TYPES[arr.dtype]) + _f(8, name)
        if arr.nbytes >= 65536:
            self.data.write(b"\0" * (-self.data.tell() % 64))
            off = self.data.tell()
            self.data.write(np.ascontiguousarray(arr).tobytes())
            where = [("location", DATA), ("offset", str(off)), ("length", str(arr.nbytes))]
            self.inits.append(head + b"".join(_f(13, _f(1, k) + _f(2, v)) for k, v in where) + _f(14, 1))
        else:
            self.inits.append(head + _f(9, np.ascontiguousarray(arr).tobytes()))
        return name

    def node(self, op, ins, outs=None, **attrs):
        outs = outs or [self.tmp()]
        b = b"".join(_f(1, i) for i in ins) + b"".join(_f(2, o) for o in outs) + _f(4, op)
        for k, v in attrs.items():
            if isinstance(v, list):
                b += _f(5, _f(1, k) + b"".join(_f(8, int(x)) for x in v) + _f(20, 7))
            elif isinstance(v, float):
                b += _f(5, _f(1, k) + _f(2, v) + _f(20, 1))
            else:
                b += _f(5, _f(1, k) + _f(3, v & (2 ** 64 - 1)) + _f(20, 2))     # protobuf writes a negative int as ten bytes
        self.nodes.append(_f(1, b))
        return outs[0]

    def model(self, inputs, outputs):
        g = b"".join(self.nodes) + _f(2, "parakeet_encoder") + b"".join(_f(5, i) for i in self.inits)
        g += b"".join(_f(11, _value_info(n, d)) for n, d in inputs) + b"".join(_f(12, _value_info(n, d)) for n, d in outputs)
        return _f(1, 8) + _f(2, "swell-prep") + _f(7, g) + _f(8, _f(2, 17))


class _Weights:
    """model.safetensors without loading it: a tensor's bytes are read when asked for, and a ternary one is unpacked then."""

    def __init__(self, path, manifest):
        self.f = open(path, "rb")
        self.m = mmap.mmap(self.f.fileno(), 0, access=mmap.ACCESS_READ)
        n = struct.unpack("<Q", self.m[:8])[0]
        self.head = json.loads(self.m[8:8 + n])
        self.base = 8 + n
        self.mods = {m["name"]: m for m in manifest["quantized_modules"]}
        self.pow3 = 3 ** np.arange(5, dtype=np.uint16)

    def raw(self, k):
        h = self.head[k]
        dtype = {"F16": np.float16, "F32": np.float32, "U8": np.uint8, "I64": np.int64}[h["dtype"]]
        a, b = h["data_offsets"]
        return np.frombuffer(self.m, dtype, (b - a) // np.dtype(dtype).itemsize, self.base + a).reshape(h["shape"])

    def get(self, k):
        name = k[:-len(".weight")] if k.endswith(".weight") else None
        if name not in self.mods:
            return self.raw(k).astype(np.float32)
        m = self.mods[name]
        q, s = self.raw(name + ".qweight"), self.raw(name + ".scales").astype(np.float32)
        codes = ((q[:, :, None].astype(np.uint16) // self.pow3) % 3).reshape(q.shape[0], -1)[:, :m["in_features"]].astype(np.int8) - 1
        w = codes.astype(np.float32) * np.repeat(s, m["group_size"], axis=1)[:, :m["in_features"]]
        return w[:, :, None] if m["as_conv1d"] else w


def _build_encoder(w, out_dir):
    """The encoder for one padded window, masks as inputs: the same math as the model, with the big matmuls in int8 per output channel.
    Convolutions, norms and the projector stay float."""
    g = _Graph(os.path.join(out_dir, DATA))
    init, node, tmp = g.init, g.node, g.tmp
    shape = lambda name, dims: init(name, np.array(dims, np.int64))

    def linear(x, weight, p, quant=True):
        """x [1, L, in] @ weight^T, where weight is [out, in]."""
        if not quant:
            return node("MatMul", [x, init(p + "_w", weight.T.copy())])
        sc = np.maximum(np.abs(weight).max(1), 1e-8) / QMAX
        wq = np.clip(np.rint(weight / sc[:, None]), -QMAX, QMAX).astype(np.int8).T.copy()
        xq, xs, xz = tmp(), tmp(), tmp()
        node("DynamicQuantizeLinear", [x], [xq, xs, xz])
        y = node("Cast", [node("MatMulInteger", [xq, init(p + "_q", wq), xz])], to=FLOAT)
        return node("Mul", [node("Mul", [y, xs]), init(p + "_s", sc.astype(np.float32))])

    _ln = lambda x, w_, b, p: node("LayerNormalization", [x, init(p + "_g", w_), init(p + "_be", b)], axis=-1, epsilon=1e-5)

    silu = lambda x: node("Mul", [x, node("Sigmoid", [x])])
    scale = lambda x, c: node("Mul", [x, init(tmp(), np.array(c, np.float32))])
    add = lambda a, b: node("Add", [a, b])

    inv = 1.0 / (10000.0 ** (np.arange(0, D, 2, dtype=np.float32) / D))
    pos = np.arange(L3 - 1, -L3, -1, dtype=np.float32)[:, None] * inv[None]
    pe = np.stack([np.sin(pos), np.cos(pos)], -1).reshape(2 * L3 - 1, D).astype(np.float32)

    def conv(x, p, name, group=1, stride=2, pad=1):
        wt, b = w.get(p + ".weight"), w.get(p + ".bias")
        k = wt.shape[-1]
        return node("Conv", [x, init(name + "_w", wt), init(name + "_b", b)], kernel_shape=[k, k], strides=[stride] * 2, pads=[pad] * 4, group=group)

    mask = lambda x, m, t: node("Mul", [x, node("Reshape", [m, shape(f"sh_m{t}", [1, 1, t, 1])])])
    s = "encoder.subsampling.layers."
    x = node("Reshape", ["features", shape("sh_f", [1, 1, T, 128])])
    x = node("Relu", [mask(conv(x, s + "0", "s0"), "m1", L1)])
    x = mask(conv(x, s + "2", "s2", group=256), "m2", L2)
    x = node("Relu", [conv(x, s + "3", "s3", stride=1, pad=0)])
    x = mask(conv(x, s + "5", "s5", group=256), "m3", L3)
    x = node("Relu", [conv(x, s + "6", "s6", stride=1, pad=0)])
    x = node("Reshape", [node("Transpose", [x], perm=[0, 2, 1, 3]), shape("sh_sub", [1, L3, 4096])])
    x = node("Add", [linear(x, w.get("encoder.subsampling.linear.weight"), "sublin", quant=False), init("sublin_b", w.get("encoder.subsampling.linear.bias"))])

    keep = node("Reshape", ["m3", shape("sh_keep", [1, L3, 1])])
    abias = node("Reshape", ["attn_bias", shape("sh_ab", [1, 1, L3, L3])])
    sh_head, sh_bd = shape("sh_head", [1, L3, HEADS, HD]), shape("sh_bd", [1, HEADS, 2 * L3, L3])
    sh_bd2, sh_o = shape("sh_bd2", [1, HEADS, L3, 2 * L3 - 1]), shape("sh_o", [1, L3, D])
    ax2, ax3 = init("ax2", np.array([2], np.int64)), init("ax3", np.array([3], np.int64))
    s0, s1, e_big, e_l = (init(n, np.array([v], np.int64)) for n, v in (("st0", 0), ("st1", 1), ("en_big", 2 ** 31 - 1), ("enL", L3)))
    for i in range(LAYERS):
        P, q = f"encoder.layers.{i}.", f"l{i}_"

        def ff(x, k):
            h = _ln(x, w.get(P + f"norm_feed_forward{k}.weight"), w.get(P + f"norm_feed_forward{k}.bias"), q + f"nff{k}")
            h = silu(linear(h, w.get(P + f"feed_forward{k}.linear1.weight"), q + f"ff{k}a"))
            return add(x, scale(linear(h, w.get(P + f"feed_forward{k}.linear2.weight"), q + f"ff{k}b"), 0.5))

        def heads(t):
            return node("Transpose", [node("Reshape", [t, sh_head])], perm=[0, 2, 1, 3])

        x = ff(x, 1)
        h = _ln(x, w.get(P + "norm_self_att.weight"), w.get(P + "norm_self_att.bias"), q + "nsa")
        A = P + "self_attn."
        qq, kk, vv = (heads(linear(h, w.get(A + f"{n}_proj.weight"), q + n)) for n in "qkv")
        qu = add(qq, init(q + "bu", w.get(A + "bias_u").reshape(1, HEADS, 1, HD)))
        qv = add(qq, init(q + "bv", w.get(A + "bias_v").reshape(1, HEADS, 1, HD)))
        r = (pe @ w.get(A + "relative_k_proj.weight").T).reshape(2 * L3 - 1, HEADS, HD).transpose(1, 2, 0)[None]
        bd = node("MatMul", [qv, init(q + "r", r.astype(np.float32))])
        bd = node("Pad", [bd, init("pads_rs", np.array([0, 0, 0, 1, 0, 0, 0, 0], np.int64))])     # the relative shift
        bd = node("Slice", [node("Reshape", [bd, sh_bd]), s1, e_big, ax2])
        bd = node("Slice", [node("Reshape", [bd, sh_bd2]), s0, e_l, ax3])
        ac = node("MatMul", [qu, node("Transpose", [kk], perm=[0, 1, 3, 2])])
        p_ = node("Softmax", [add(scale(add(ac, bd), float(HD ** -0.5)), abias)], axis=-1)
        o = node("Reshape", [node("Transpose", [node("MatMul", [p_, vv])], perm=[0, 2, 1, 3]), sh_o])
        x = add(x, linear(o, w.get(A + "o_proj.weight"), q + "o"))
        C = P + "conv."
        h = _ln(x, w.get(P + "norm_conv.weight"), w.get(P + "norm_conv.bias"), q + "nc")
        h = linear(h, w.get(C + "pointwise_conv1.weight")[:, :, 0], q + "pw1")
        a = node("Slice", [h, s0, init("e1024", np.array([D], np.int64)), ax2])
        gate = node("Slice", [h, init("s1024", np.array([D], np.int64)), e_big, ax2])
        h = node("Transpose", [node("Mul", [node("Mul", [a, node("Sigmoid", [gate])]), keep])], perm=[0, 2, 1])
        # The batch norm folded into the depthwise convolution: it only ever runs in eval mode.
        bn = w.get(C + "norm.weight") / np.sqrt(w.get(C + "norm.running_var") + 1e-5)
        wd = w.get(C + "depthwise_conv.weight") * bn[:, None, None]
        bd_ = w.get(C + "norm.bias") - w.get(C + "norm.running_mean") * bn
        h = node("Conv", [h, init(q + "dw_w", wd.astype(np.float32)), init(q + "dw_b", bd_.astype(np.float32))], kernel_shape=[9], pads=[4, 4], group=D)
        h = node("Transpose", [silu(h)], perm=[0, 2, 1])
        x = add(x, linear(h, w.get(C + "pointwise_conv2.weight")[:, :, 0], q + "pw2"))
        x = ff(x, 2)
        x = _ln(x, w.get(P + "norm_out.weight"), w.get(P + "norm_out.bias"), q + "no")
    y = node("Add", [node("MatMul", [x, init("proj_w", w.get("encoder_projector.weight").T.copy())]), init("proj_b", w.get("encoder_projector.bias"))])
    node("Reshape", [y, shape("sh_out", [L3, 640])], ["enc"])
    g.data.flush()
    os.fsync(g.data.fileno())
    g.data.close()
    inputs = [("features", [T, 128]), ("m1", [L1, 1]), ("m2", [L2, 1]), ("m3", [L3, 1]), ("attn_bias", [L3, L3])]
    with open(os.path.join(out_dir, GRAPH), "wb") as f:
        f.write(g.model(inputs, [("enc", [L3, 640])]))
        f.flush()
        os.fsync(f.fileno())


def build(src, out_dir):
    """src holds FILES. Writes GRAPH, DATA, DECODER and TOKENIZER into out_dir."""
    with open(os.path.join(src, "ternary.json")) as f:
        manifest = json.load(f)
    w = _Weights(os.path.join(src, "model.safetensors"), manifest)
    _build_encoder(w, out_dir)
    # As stored, fp16: the runtime widens what it needs.
    dec = {"embedding": "decoder.embedding.weight", "dec_proj_w": "decoder.decoder_projector.weight", "dec_proj_b": "decoder.decoder_projector.bias",
           "joint_w": "joint.head.weight", "joint_b": "joint.head.bias"}
    for l in range(2):
        dec.update({f"w_ih{l}": f"decoder.lstm.weight_ih_l{l}", f"w_hh{l}": f"decoder.lstm.weight_hh_l{l}", f"b_ih{l}": f"decoder.lstm.bias_ih_l{l}", f"b_hh{l}": f"decoder.lstm.bias_hh_l{l}"})
    with open(os.path.join(out_dir, DECODER), "wb") as f:
        np.savez(f, **{k: w.raw(v).astype(np.float16) for k, v in dec.items()})
        f.flush()
        os.fsync(f.fileno())
    shutil.copy(os.path.join(src, "tokenizer.json"), os.path.join(out_dir, TOKENIZER))


def _download(name, dest, log):
    url = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{name}"
    log(f"Redux: downloading {name}")
    h = hashlib.sha256()
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "swell-prep"}), timeout=60) as r, open(dest, "wb") as out:
        while b := r.read(1 << 20):
            h.update(b)
            out.write(b)
    if h.hexdigest() != FILES[name]:
        raise RuntimeError(f"Redux: {name} failed its checksum")


def ensure(log=print):
    """The built directory, downloading and building first if it isn't here. Peak disk about 900 MB, about 700 MB after."""
    final = cache_dir("models", f"parakeet-redux-{BUILD}")
    if os.path.isfile(os.path.join(final, GRAPH)):
        return final
    parent = os.path.dirname(final)
    os.makedirs(parent, exist_ok=True)
    with open(final + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)         # another process may be on this: it waits, then finds the result
        if os.path.isfile(os.path.join(final, GRAPH)):
            return final
        for old in os.listdir(parent):           # what a killed build left, of this build or any other
            if old.startswith("parakeet-redux-") and not old.endswith(".lock") and ".tmp" in old:
                shutil.rmtree(os.path.join(parent, old), ignore_errors=True)
        work = tempfile.mkdtemp(prefix=f"parakeet-redux-{BUILD}.tmp", dir=parent)
        try:
            src, out = os.path.join(work, "src"), os.path.join(work, "out")
            os.makedirs(src)
            os.makedirs(out)
            for name in FILES:
                _download(name, os.path.join(src, name), log)
            log("Redux: building the int8 model, once")
            build(src, out)
            os.rename(out, final)
            d = os.open(parent, os.O_RDONLY)
            try:
                os.fsync(d)
            finally:
                os.close(d)
        finally:
            shutil.rmtree(work, ignore_errors=True)
    return final
