"""Which Splice samples a vocal stem uses. The matcher and its index belong to the extension: helper/sample-match.js, and the index in the
data directory, downloaded the first time someone asks for a song's samples. No audio is stored or sent anywhere: only the match results go in the
sidecar, and the stem they came from is deleted with the rest of the song's work directory."""
import json
import os
import subprocess
import tarfile

import numpy as np

from . import models
from .paths import cache_dir, data_dir, extension_dir

MATCH_RATE = 16000
INDEX = "https://github.com/KTibow/swell-sample-index/releases/download/v1/swell-sample-index.tar"
INDEX_SHA256 = "8d34e139009c0ca45361c0fc0a8cff0dae589cc6509e414dcd2c9852ab1f9cfd"


def index_ready():
    return os.path.exists(data_dir("sample-index", "manifest.json"))


def fetch_index(log=print):
    log("sample index: downloading")
    tar = cache_dir("work", "swell-sample-index.tar")
    models.download(INDEX, INDEX_SHA256, tar)
    with tarfile.open(tar) as t:
        # The manifest goes last, since index_ready() looks for it.
        t.extractall(data_dir("sample-index"), sorted(t.getmembers(), key=lambda f: f.name == "manifest.json"), filter="data")
    os.unlink(tar)


def write_stem(voc, rate, path):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(rate), "-ac", "1", "-i", "-", "-f", "f32le", "-ar", str(MATCH_RATE), path],
                   input=np.asarray(voc, dtype=np.float32).tobytes(), check=True)


def decode_stem(audio, path):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", audio, "-f", "f32le", "-ac", "1", "-ar", str(MATCH_RATE), path], check=True)


def match(stem, log=print):
    """{index, seconds, voiced, hits}: see docs/SIDECAR.md."""
    r = subprocess.run(["gjs", "-m", os.path.join(extension_dir(), "helper", "sample-match.js"), stem], capture_output=True, text=True)
    if r.returncode != 0:
        tail = r.stderr.strip().splitlines()[-1:] or [f"sample-match exited with {r.returncode}"]
        raise RuntimeError(tail[0])
    found = json.loads(r.stdout)
    log(f"samples: {len(found['hits'])} matches in {found['seconds']} s")
    return found
