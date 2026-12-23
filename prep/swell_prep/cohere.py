"""Cohere Transcribe 2.0 Nano (Apache-2.0), cut down to the part that times words.

The model is 24 layers and a decoder that writes text, but its word timing comes out at layer 8, and Swell already has the text. So this keeps
only what that output depends on, and downloads just those bytes of the public ONNX export: 186 MB of the 423. What's kept isn't changed.

A build that's killed leaves a temp directory and no result: the finished directory only appears, by rename, once everything's on disk.
"""
import fcntl
import hashlib
import os
import shutil
import tempfile
import urllib.request

from .paths import cache_dir

REPO, REVISION = "onnx-community/cohere-transcribe-2.0-nano-ONNX", "772ddbc4c50b683b944afd58dc48e1bbc9040797"
SOURCE, WEIGHTS, SPELLING = "onnx/encoder_model_q4.onnx", "onnx/encoder_model_q4.onnx_data", "alignment_tokenizer/tokenizer.json"
SHA = {SOURCE: "785079b9d128be0c60875457f9d532d54a3877f9872a508618951c5806341030",
       SPELLING: "408e25243b93fe1e1bf62eb77bc2dece0e969f2a9175d95b0b0ba98aaea40801"}
WORDS = "word_timestamp_logits"
BUILT = "64c36d10ccdbc311f2b19a17cbfd67ca4d68a7bbf3ac29e1e283b255edd8356e"     # what the finished model must hash to, so a changed or broken download can't pass
GRAPH, DATA, TOKENIZER = "cohere.onnx", "cohere.data", "tokenizer.json"
JOIN = 1 << 20              # wanted weights this close together in the file come in one request


def _read_varint(b, i):
    n = s = 0
    while True:
        c = b[i]
        i += 1
        n |= (c & 127) << s
        if c < 128:
            return n, i
        s += 7


def _varint(n):
    out = bytearray()
    while n > 127:
        out.append(n & 127 | 128)
        n >>= 7
    out.append(n)
    return bytes(out)


def _fields(b):
    """(field number, its value, its raw bytes) of one protobuf message."""
    i = 0
    while i < len(b):
        a = i
        key, i = _read_varint(b, i)
        kind = key & 7
        if kind == 0:
            v, i = _read_varint(b, i)
        elif kind == 2:
            n, i = _read_varint(b, i)
            v, i = b[i:i + n], i + n
        else:
            v, i = None, i + {1: 8, 5: 4}[kind]
        yield key >> 3, v, b[a:i]


def _bytes(field, v):
    return _varint(field << 3 | 2) + _varint(len(v)) + v


def _external(tensor):
    """(offset, length) in the weight file, or None if the tensor is inline."""
    e = {}
    for f, v, _ in _fields(tensor):
        if f == 13:
            kv = {k: x for k, x, _ in _fields(v)}
            e[bytes(kv[1])] = bytes(kv[2])
    return (int(e.get(b"offset", 0)), int(e[b"length"])) if e else None


def cut(model, outputs, data_name):
    """The model with only what `outputs` need, its weights packed. Also [(offset in the original, length, offset in the new)]."""
    graph = next(v for f, v, _ in _fields(model) if f == 7)
    fields = list(_fields(graph))
    nodes = [([bytes(v) for f, v, _ in _fields(n) if f == 1], [bytes(v) for f, v, _ in _fields(n) if f == 2]) for f, n, _ in fields if f == 1]
    maker = {o: i for i, (_, outs) in enumerate(nodes) for o in outs}
    want, used, todo = set(), set(), [o.encode() for o in outputs]
    while todo:
        x = todo.pop()
        if x in used:
            continue
        used.add(x)
        if x in maker and maker[x] not in want:
            want.add(maker[x])
            todo += nodes[maker[x]][0]
    name = lambda b, field: next((bytes(v) for f, v, _ in _fields(b) if f == field), b"")
    parts = sorted(e for f, v, _ in fields if f == 5 and name(v, 8) in used and (e := _external(v)))
    where, at = {}, 0
    for off, n in parts:
        if off not in where:
            where[off] = at
            at += n + -n % 64
    out, k = [], -1
    for f, v, raw in fields:
        if f == 1:
            k += 1
            if k in want:
                out.append(raw)
        elif f == 5:
            if name(v, 8) not in used:
                continue
            e = _external(v)
            if e:
                keep = b"".join(r for g, _, r in _fields(v) if g not in (13, 14))
                spec = ((b"location", data_name.encode()), (b"offset", str(where[e[0]]).encode()), (b"length", str(e[1]).encode()))
                raw = _bytes(5, keep + b"".join(_bytes(13, _bytes(1, a) + _bytes(2, b)) for a, b in spec) + b"\x70\x01")
            out.append(raw)
        elif f == 12:
            if name(v, 1).decode() in outputs:
                out.append(raw)
        elif f != 13:                   # not the shape notes: most are for nodes that are gone
            out.append(raw)
    new = b"".join(r if f != 7 else _bytes(7, b"".join(out)) for f, _, r in _fields(model))
    return new, [(o, n, where[o]) for o, n in dict(parts).items()]


def _get(name, a=None, n=None):
    """A file of the export, or n bytes of it from a."""
    head = {"User-Agent": "swell-prep"}
    if a is not None:
        head["Range"] = f"bytes={a}-{a + n - 1}"
    with urllib.request.urlopen(urllib.request.Request(f"https://huggingface.co/{REPO}/resolve/{REVISION}/{name}", headers=head), timeout=60) as r:
        if a is not None and r.status != 206:
            raise RuntimeError("Cohere: the server doesn't send parts of files")
        b = r.read()
    if n is not None and len(b) != n:
        raise RuntimeError(f"Cohere: {name} came short")
    return b


def build(out, log=print):
    small = {name: _get(name) for name in SHA}
    for name, sha in SHA.items():
        if hashlib.sha256(small[name]).hexdigest() != sha:
            raise RuntimeError(f"Cohere: {name} failed its checksum")
    model, parts = cut(small[SOURCE], [WORDS], DATA)
    runs = []
    for o, n, at in parts:
        if runs and o - (runs[-1][-1][0] + runs[-1][-1][1]) < JOIN and o + n - runs[-1][0][0] < 32 << 20:
            runs[-1].append((o, n, at))
        else:
            runs.append([(o, n, at)])
    log(f"Cohere: downloading {sum(n for _, n, _ in parts) / 1e6:.0f} MB")
    h, end = hashlib.sha256(model), 0
    with open(os.path.join(out, DATA), "wb") as f:
        for r in runs:
            a = r[0][0]
            b = _get(WEIGHTS, a, r[-1][0] + r[-1][1] - a)
            for o, n, at in r:
                piece = b"\0" * (at - end) + b[o - a:o - a + n]
                f.write(piece)
                h.update(piece)
                end = at + n
        f.flush()
        os.fsync(f.fileno())
    if h.hexdigest() != BUILT:
        raise RuntimeError("Cohere: the cut model failed its checksum")
    for name, b in ((GRAPH, model), (TOKENIZER, small[SPELLING])):
        with open(os.path.join(out, name), "wb") as f:
            f.write(b)
            f.flush()
            os.fsync(f.fileno())


def ensure(log=print):
    """The model's directory, downloading it first if it isn't here."""
    final = cache_dir("models", f"cohere-nano-{BUILT[:12]}")
    if os.path.isdir(final):
        return final
    parent = os.path.dirname(final)
    os.makedirs(parent, exist_ok=True)
    with open(final + ".lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)         # another process may be on this: it waits, then finds the result
        if os.path.isdir(final):
            return final
        for old in os.listdir(parent):           # what a killed build left
            if old.startswith("cohere-nano-") and ".tmp" in old:
                shutil.rmtree(os.path.join(parent, old), ignore_errors=True)
        work = tempfile.mkdtemp(prefix=f"cohere-nano-{BUILT[:12]}.tmp", dir=parent)
        try:
            build(work, log)
            os.rename(work, final)
            d = os.open(parent, os.O_RDONLY)
            try:
                os.fsync(d)
            finally:
                os.close(d)
        finally:
            shutil.rmtree(work, ignore_errors=True)
        for old in os.listdir(parent):           # the model that timed words before this one, 690 MB
            if old.startswith("parakeet-redux-"):
                p = os.path.join(parent, old)
                shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) else os.unlink(p)
    return final
