#!/usr/bin/env python3
"""PYTHON tests/prep_test.py, a Python with numpy — no models needed: upload matching, text and forced alignment, the speech model's download, samples."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "prep"))
try:
    import numpy  # noqa
except ImportError:
    sys.exit(f"FAILED: tests/prep_test.py needs numpy and {sys.executable} doesn't have it. Use a Python that does: make test PREP_PYTHON=/path/to/python")
from swell_prep import fetch
import tempfile, types
fails = 0
def eq(name, got, want):
    global fails
    if got != want:
        fails += 1
        print(f"FAIL {name}: {got!r} != {want!r}")
up = lambda **k: dict({"duration": 217, "title": "Disphing - incentive", "channel": "Disphing"}, **k)
eq("match", fetch.matches("Disphing", "incentive", 217, up()), True)
eq("duration", fetch.matches("Disphing", "incentive", 217, up(duration=193)), False)
eq("artist", fetch.matches("Disphing", "incentive", 217, up(title="incentive", channel="Other")), False)
eq("remix upload", fetch.matches("Disphing", "incentive", 217, up(title="Disphing - incentive (Remix)")), False)
eq("live upload", fetch.matches("Disphing", "incentive", 217, up(title="Disphing - incentive live at home")), False)
eq("karaoke", fetch.matches("Disphing", "incentive", 217, up(title="incentive karaoke Disphing")), False)
eq("wanted remix", fetch.matches("Disphing", "incentive (Remix)", 217, up(title="Disphing - incentive (Remix)")), True)
eq("topic artists field", fetch.matches("Tanger", "forever.", 136, {"duration": 136, "title": "forever.", "channel": "Release - Topic", "artists": ["Tanger"]}), True)
# word timing, on made-up scores: two labels, and each says outright which frames it's in
import numpy as np
from swell_prep import force
def song(seconds, said, quiet=()):
    """said: (label, start, end). The voice is loud all along, but for quiet's stretches."""
    scores = np.full((int(seconds / force.FRAME), 2), -8, np.float32)
    db = np.full(int(seconds * 100), -20.0)
    for k, a, b in said:
        scores[round(a / force.FRAME):round(b / force.FRAME), k] = 8
    for a, b in quiet:
        db[int(a * 100):int(b * 100)] = -90
    return scores, db
def timed_by(how, scores, db, *lines):
    ls = [dict(l, words=force.words(l["text"])) for l in lines]
    labels = [[[{"a": 0, "b": 1}[c] for c in w.strip() if c in "ab"] for w in l["words"]] for l in ls]
    return how(scores, labels, db, ls)
near = lambda got, want, by=0.1: len(got) == len(want) and all(abs(a - b) <= by for a, b in zip(got, want))
at = lambda l, k="t": [round(w[k], 2) for w in l["words"]]
said = [(0, 1.04, 1.44), (1, 1.44, 2.0), (0, 5.04, 5.44), (1, 5.44, 6.0)]
heard = song(9, said, [(0, 1.04), (2, 5.04), (6, 9)])
two = [{"text": "a b", "t": 1.0, "end": 5.0}, {"text": "a  b", "t": 5.0, "end": 8.0}]
ls, st = timed_by(force.force_lines, *heard, *two)
eq("words are where they're heard", [near(at(l), w) for l, w in zip(ls, ([1.04, 1.44], [5.04, 5.44]))], [True, True])
eq("words keep their spacing", "".join(w["text"] for w in ls[1]["words"]), "a  b")
eq("a word ends where the next starts", ls[0]["words"][0]["end"], ls[0]["words"][1]["t"])
eq("every word heard", (st["lyric_words"], st["matched"], st["placed"]), (4, 4, 0))
eq("and no line is unsure", (st["sung_lines"], st["unsure"]), (2, []))
ls, st = timed_by(force.force_lines, *heard, *[dict(l, t=l["t"] - 0.5, end=l["end"] - 0.5) for l in two])
eq("a lyric that's early all along is moved to the audio's times", (near([st["offset"]], [0.5]), near([l["t"] for l in ls], [1.0, 5.0]), near(at(ls[1]), [5.04, 5.44])), (True, True, True))
ls, st = timed_by(force.force_lines, *heard, *[dict(l, t=l["t"] + 1.5, end=l["end"] + 1.5) for l in [{"text": "", "t": -0.6, "end": 1.0}, *two]])
eq("a late one too, but to no time before the song", (near([st["offset"]], [-1.5]), min(l["t"] for l in ls) >= 0, near(at(ls[2]), [5.04, 5.44])), (True, True, True))
ls, st = timed_by(force.force_lines, *heard, {"text": "a x b", "t": 1.0, "end": 5.0}, two[1])
eq("a word without labels sits between its neighbours, marked", ([w["placed"] for w in ls[0]["words"]], at(ls[0]) == sorted(at(ls[0]))), ([False, True, False], True))
ls, st = timed_by(force.force_lines, *heard, {"text": "x y z", "t": 1.0, "end": 5.0})
eq("a line without any gets times, and isn't matched", (at(ls[0]) == sorted(at(ls[0])), st["matched"], st["placed"]), (True, 0, 3))
eq("with nothing to sing, it's no line to be unsure of", (st["sung_lines"], st["unsure"]), (0, []))
ls, st = timed_by(force.force_lines, *song(9, [], [(0, 9)]), *two)
eq("neither is a lyric nobody sings", (all(w["t"] is not None for l in ls for w in l["words"]), st["matched"]), (True, 0))
spans = lambda ls: [[round(l["words"][0]["t"], 2), round(l["words"][-1]["end"], 2)] for l in ls]
eq("and all of its lines are unsure, from their first word to the end of the last", (st["sung_lines"], st["unsure"]), (2, spans(ls)))
ls, st = timed_by(force.force_lines, *song(9, said[:2], [(0, 1.04), (2, 5.04), (6, 9)]), *two)
eq("only the line that isn't heard is", (st["sung_lines"], st["unsure"]), (2, spans(ls[1:])))
ls, st = timed_by(force.force_lines, *heard, *two, {"text": "a", "t": 20.0, "end": 21.0})
eq("so is one that comes after the song", (st["sung_lines"], st["unsure"]), (3, spans(ls[2:])))
# The model says "b" twice as clearly in a stretch where nobody sings: the voice decides.
scores, db = song(9, [(0, 1.04, 1.44), (1, 1.6, 2.0), (1, 3.6, 4.0)], [(0, 1.04), (2, 9)])
ls, st = timed_by(force.force_lines, scores, db, {"text": "a b", "t": 1.0, "end": 5.0})
eq("a word isn't put where it's quiet", at(ls[0])[1] < 2, True)
# The first line's "b" is sung too softly to tell, and the next line opens on a clear one.
mumbled = [{"text": "a b", "t": 1.0, "end": 3.0}, {"text": "b a", "t": 3.0, "end": 5.0}]
scores, db = song(9, [(0, 1.04, 1.44), (1, 3.04, 3.28), (0, 3.28, 3.68)], [(0, 1.04), (2, 3.04), (3.7, 9)])
scores[18:25, 1] = -1
ls, st = timed_by(force.force_lines, scores, db, *mumbled)
eq("a line doesn't take the next one's words", (near(at(ls[0]), [1.04, 1.44]), near(at(ls[1]), [3.04, 3.28])), (True, True))
eq("no word is over as it starts", min(w["end"] - w["t"] for l in ls for w in l["words"]) > 0.05, True)
eq("not even if the voice stops right there", force._Voice(np.where(np.arange(900) < 98, -20.0, -90.0)).end(1.0, -20, 100, 3.0) > 1.05, True)
over = [{"text": "a b", "t": 1.0, "end": 2.7}, {"text": "a", "t": 2.7, "end": 5.0}]
ls, st = timed_by(force.force_lines, *song(9, [(0, 1.04, 1.44), (0, 2.4, 3.04), (1, 2.4, 3.04)], [(0, 1.04), (3.1, 9)]), *over)
eq("two voices can still sing over each other", (near(at(ls[0]), [1.04, 2.4]), near(at(ls[1]), [2.4])), (True, True))
# The model hears a held "b" as it starts and, more clearly, as it ends.
ls, st = timed_by(force.force_lines, *song(9, [(0, 1.04, 1.44), (1, 1.44, 1.6), (1, 3.44, 3.84)], [(0, 1.04), (4, 9)]), {"text": "a b", "t": 1.0, "end": 5.0})
eq("a held word starts where it's first heard, and lasts", (near(at(ls[0]), [1.04, 1.44]), near(at(ls[0], "end"), [1.44, 4.0], 0.2)), (True, True))
ls, st = timed_by(force.force_lines, *song(9, [(0, 1.04, 1.44), (1, 2.0, 2.48), (1, 3.04, 3.2)], [(0, 1.04), (1.44, 2.0), (2.48, 3.04), (3.5, 9)]), {"text": "a b b", "t": 1.0, "end": 5.0})
eq("the same word twice takes two sounds", near(at(ls[0]), [1.04, 2.0, 3.04]), True)
eq("a word's hyphenated parts are timed on their own", [force.words(t) for t in ("(who I-I-I)  co- one", "uh--oh -yeah- ")], [["(who ", "I-", "I-", "I)  ", "co- ", "one"], ["uh--oh ", "-yeah- "]])
ls, st = timed_by(force.force_plain, *heard, {"text": "a b"}, {"text": "a b"})
eq("lyrics without times find their lines", (near([l["t"] for l in ls], [1.04, 5.04], 0.15), near(at(ls[1]), [5.04, 5.44], 0.15)), (True, True))
eq("not when nobody sings them", timed_by(force.force_plain, *song(9, [], [(0, 9)]), {"text": "a b"}, {"text": "a b"})[0], None)
eq("nor without a label", timed_by(force.force_plain, *heard, {"text": "x"})[0], None)
# The speech model's download: a kill leaves nothing that looks finished, and the next try cleans up and starts over.
from swell_prep import asr, cohere
_d = tempfile.mkdtemp(prefix="swell-cohere-")
_cache = os.environ.get("XDG_CACHE_HOME")
os.environ["XDG_CACHE_HOME"] = _d
_real = cohere.build
def _dies(out, log):
    open(os.path.join(out, cohere.DATA), "w").write("half")
    raise KeyboardInterrupt("killed")
cohere.build = _dies
_models = cohere.cache_dir("models")
_final = os.path.join(_models, f"cohere-nano-{cohere.BUILT[:12]}")
os.makedirs(os.path.join(_models, "parakeet-redux-1"))
try:
    cohere.ensure(lambda m: None)
    eq("a download that dies raises", True, False)
except KeyboardInterrupt:
    pass
eq("a download that dies leaves no result", os.path.exists(_final), False)
eq("and the old model stays until there's a new one", os.path.exists(os.path.join(_models, "parakeet-redux-1")), True)
os.makedirs(_final + ".tmpstale/out")
_built = []
def _builds(out, log):
    _built.append(1)
    open(os.path.join(out, cohere.GRAPH), "w").close()
cohere.build = _builds
eq("the next try finishes", cohere.ensure(lambda m: None), _final)
eq("what's left over and the old model are gone", sorted(x for x in os.listdir(_models) if not x.endswith(".lock")), [os.path.basename(_final)])
eq("once it's there, nothing's fetched", (cohere.ensure(lambda m: None), len(_built)), (_final, 1))
cohere.build = _real
if _cache is None:
    del os.environ["XDG_CACHE_HOME"]
else:
    os.environ["XDG_CACHE_HOME"] = _cache
# Cutting the model: in a toy one, "words" needs the first node and its weight, and the text output needs both.
_m = cohere._bytes
_entry = lambda k, v: _m(13, _m(1, k) + _m(2, v))
_weight = lambda name, off, n: _m(5, _m(8, name) + _entry(b"location", b"old") + _entry(b"offset", b"%d" % off) + _entry(b"length", b"%d" % n) + b"\x70\x01")
_node = lambda ins, out: _m(1, b"".join(_m(1, i) for i in ins) + _m(2, out))
_toy = _m(2, b"toy") + _m(7, _node([b"sound", b"w1"], b"words") + _node([b"words", b"w2"], b"text") + _weight(b"w1", 4096, 10) + _weight(b"w2", 0, 20)
                          + _m(11, _m(1, b"sound")) + _m(12, _m(1, b"words")) + _m(12, _m(1, b"text")))
_new, _parts = cohere.cut(_toy, ["words"], "new")
eq("only the weights it needs, packed from the start", _parts, [(4096, 10, 0)])
eq("and only the nodes, outputs and weights it needs", _new, _m(2, b"toy") + _m(7, _node([b"sound", b"w1"], b"words") + _m(5, _m(8, b"w1") + _entry(b"location", b"new")
   + _entry(b"offset", b"0") + _entry(b"length", b"10") + b"\x70\x01") + _m(11, _m(1, b"sound")) + _m(12, _m(1, b"words"))))
eq("varint", (cohere._varint(300), cohere._read_varint(bytes([0xAC, 0x02]), 0)), (bytes([0xAC, 0x02]), (300, 2)))
# What the labels leave out of a word, and what it's split into
eq("a word as the labels spell it", [asr.spell(w) for w in ("Don\u2019t,", "(Oh)", "Stra\u00dfe", "3.5", "\u2026", "you\u2014me", "R&B")], ["dont", "oh", "strasse", "3.5", "", "you me", "r and b"])
_t = os.path.join(_d, "tokenizer.json")
import json
json.dump({"model": {"vocab": {"\u2581": 0, "a": 1, "b": 2, "ab": 3, "\u2581ab": 4, "<0xC4>": 5, "<0x8D>": 6}, "merges": [["a", "b"], ["\u2581", "ab"]]}}, open(_t, "w"))
_t = asr.Tokenizer(_t)
eq("a word in pieces, a letter it lacks as bytes", (_t.encode("Ab!"), _t.encode("b\u010d"), _t.encode("!")), ([4], [0, 2, 5, 6], []))
eq("one frame of features per 10 ms", asr.features(np.random.default_rng(0).normal(size=16000).astype(np.float32)).shape, (100, 128))
from swell_prep.prep import lyricsfile
timed = lambda *ws: [{"text": w, "t": t, "end": t + 0.3} for w, t in ws]
ls = [{"text": "one two three", "t": 0, "end": 1.1, "words": timed(("one", 0), ("two", 0.4), ("three", 0.8))}, {"text": "four", "t": 9, "end": 9.3, "words": timed(("four", 9))}]
y = lyricsfile("A", "T", 20, ls)
eq("lyricsfile words", y.count("start_ms"), 2 + 4)
# A song's samples: not there, the song still works; the sidecar only changes in that one field.
import json, re
from swell_prep import prep as prep_mod, samples, separate
d = tempfile.mkdtemp(prefix="swell-samples-")
os.environ["XDG_DATA_HOME"] = d
os.environ["XDG_CACHE_HOME"] = d
eq("no index, no samples", samples.index_ready(), False)
p = prep_mod.Prep(log=lambda m: None)
samples.match = lambda stem, log=print: (_ for _ in ()).throw(RuntimeError("no room"))
eq("a matcher failure doesn't fail the song", p._samples("stem"), None)
# lrclib has nothing: the visuals get made, and the speech model isn't asked what it hears.
noise = np.random.default_rng(0).normal(0, 0.1, (2, 4 * separate.SR)).astype(np.float32)
real_sep, separate.load_audio, separate.separate = (separate.load_audio, separate.separate), lambda a: noise, lambda x, core, sung=None: x * 0.5
p._core = lambda: None
def no_model():
    raise AssertionError("loaded the speech model")
p._asr = no_model
for record in (None, {}, {"plainLyrics": " "}):
    out = p._process("A", "Wordless", 0, "a.opus", record, os.path.join(d, "swell", "tracks", "wordless.json"), d, {"t0": 0})
    stage = lambda s: json.load(open(prep_mod.stage_path(s, out["path"])))
    eq(f"no lyrics ({record}): none made up, and the rest is there", (stage("words"), stage("analysis")["state"], out["lines"], "origin" in out), ({"state": "none", "reason": "no lyrics to time"}, "done", None, False))
p._time_words = lambda wav, lines, loud, stamped=True: (None, {"lyric_words": 90, "matched": 3, "sung_lines": 2, "unsure": [[1, 2]]})
out = p._process("A", "Unmatched", 0, "a.opus", {"plainLyrics": "words"}, os.path.join(d, "swell", "tracks", "unmatched.json"), d, {"t0": 0})
eq("lyrics that couldn't be timed: which, and how few of the words matched", stage("words"), {"state": "none", "reason": "too few words matched the singing",
    "made_by": {"origin": "lrclib plain lyrics + forced alignment", "source": prep_mod.source_hash({"plainLyrics": "words"}), "lyric_words": 90, "matched": 3}})
separate.load_audio, separate.separate = real_sep
# The index comes with the first search, from its own repo's release.
import hashlib, io, tarfile, urllib.error
from swell_prep import models, separate
def packed(names):
    b = io.BytesIO()
    with tarfile.open(fileobj=b, mode="w") as t:
        for n in names:
            f = tarfile.TarInfo(n)
            f.size = len(n)
            t.addfile(f, io.BytesIO(n.encode()))
    return b.getvalue()
index_dir = os.path.join(d, "swell", "sample-index")
tar = packed(["manifest.json", "meta-0.bin"])
real_open, models._open = models._open, lambda url: io.BytesIO(tar)
try:
    samples.fetch_index(lambda m: None)
    eq("a damaged index is thrown away", True, False)
except RuntimeError as e:
    eq("a damaged index is thrown away", ("checksum mismatch" in str(e), os.path.exists(index_dir)), (True, False))
samples.INDEX_SHA256 = hashlib.sha256(tar).hexdigest()
try:
    p.samples_for("nowhere.json")
except FileNotFoundError:
    pass
eq("the first search downloads the index", (samples.index_ready(), sorted(os.listdir(index_dir))), (True, ["manifest.json", "meta-0.bin"]))
eq("and leaves no archive behind", os.listdir(os.path.join(d, "swell", "work")) if os.path.isdir(os.path.join(d, "swell", "work")) else [], [])
def no_network(url):
    raise AssertionError("asked for " + url)
models._open = no_network
os.makedirs(os.path.join(d, "swell", "stems"))
open(os.path.join(d, "swell", "stems", "a.vocals.flac"), "w").close()
path = os.path.join(d, "a.json")
json.dump({"match": {"artist": "A", "title": "T"}, "analysis": {"hz": 20}}, open(path, "w"))
steps = []
samples.decode_stem = lambda audio, out: steps.append(("kept stem", os.path.basename(audio)))
prep_mod.fetch = types.SimpleNamespace(download=lambda *a: steps.append("downloaded"))
samples.match = lambda stem, log=print: {"index": "v", "seconds": 1, "voiced": 0.5, "hits": [{"name": "x"}]}
r = p.samples_for(path)
models._open = real_open
eq("a kept stem means no download", steps, [("kept stem", "a.vocals.flac")])
held = json.load(open(path))
stage = json.load(open(prep_mod.stage_path("samples", path)))
eq("only samples changes", (stage["samples"]["hits"], held["analysis"]), ([{"name": "x"}], {"hz": 20}))
eq("the result says how many", r["hits"], 1)

# Each stage in its own folder, so one can be measured or cleared across every song
whole = {"version": 1, "match": {"artist": "a"}, "made_by": {"separator": "s", "origin": "o", "matched": 3, "sung_lines": 2, "unsure": [[1.0, 2.5]]}, "lyrics": {"lrc": "x"},
         "analysis": {"tracks": 1}, "beats": {"state": "done", "rhythm": {"beats": [1]}}, "samples": {"hits": []}}
split = os.path.join(os.path.dirname(path), "split.json")
prep_mod._write_sidecar(split, whole)
read = lambda stage: json.load(open(prep_mod.stage_path(stage, split)))
eq("song file: identity only", json.load(open(split)), {"version": 1, "match": {"artist": "a"}, "made_by": {"separator": "s"}})
eq("words stage", read("words"), {"state": "done", "lyrics": {"lrc": "x"}, "made_by": {"origin": "o", "matched": 3, "sung_lines": 2, "unsure": [[1.0, 2.5]]}})
folders = re.search(r"STAGE_FOLDERS = (\{.*?\})", open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "core", "io.js")).read()).group(1)
eq("the extension looks in the same folders", json.loads(re.sub(r"(\w+):", r'"\1":', folders.replace("'", '"'))), prep_mod.STAGES)
eq("analysis stage", read("analysis"), {"state": "done", "analysis": {"tracks": 1}})
eq("beats stage", read("beats"), {"state": "done", "rhythm": {"beats": [1]}})
eq("samples stage", read("samples"), {"state": "done", "samples": {"hits": []}})
prep_mod._write_sidecar(split, {k: v for k, v in whole.items() if k != "samples"})
eq("prepared again without samples: says so", read("samples")["state"], "none")
prep_mod._write_sidecar(split, {**whole, "lyrics": {"lrc": "new"}, "analysis": {"tracks": 2}}, only=["words"])
eq("redo: only that stage changes", (read("words")["lyrics"], read("analysis")["analysis"]), ({"lrc": "new"}, {"tracks": 1}))
prep_mod._write_sidecar(split, {**whole, "match": {"artist": "someone", "lrclib": {"id": 9}}}, only=["words"])
eq("redo: which listing the words came from is kept with the song, and nothing else", json.load(open(split))["match"], {"artist": "a", "lrclib": {"id": 9}})

prep_mod._write_sidecar(split, {**whole, "match": {"artist": "a", "lrclib": {"id": 9}}, "made_by": {**whole["made_by"], "offset": 0.05}}, only=["words"])
eq("redo: how far lrclib's times were off is kept with the song", json.load(open(split))["made_by"], {"separator": "s", "offset": 0.05})

# The upload a listing named is a music video, two seconds longer than the song. The song itself is there to be found.
real = (fetch._video, fetch._search)
video, proper = (up(id=i, title="incentive", channel="Disphing", duration=d) for i, d in (("musicvideo1", 219), ("theproper12", 217)))
searched = []
def look(named, hits):
    searched.clear()
    fetch._video = lambda *a: named
    fetch._search = lambda *a: searched.append(1) or iter(hits)
    got = fetch.find_known(named["id"], "Disphing", "incentive", 217)
    return got["id"], fetch.identity(got).get("closest", False), len(searched)
eq("a named upload of the right length: no search", look(proper, [video]), ("theproper12", False, 0))
eq("a named upload that's a little off: a closer one wins", look(video, [proper]), ("theproper12", True, 1))
eq("unless there isn't one, and that's written down", look(video, []), ("musicvideo1", True, 1))
fetch._video, fetch._search = real

# Made again: the upload the song was made from, by its ID. A stage redone needs that very audio, so if it's gone, all of it is done again.
asked, made = [], {}
real = (prep_mod._sidecar_tool, prep_mod.fetch)
prep_mod._sidecar_tool = lambda *a: "" if a[0] in ("find", "same-audio", "link") else "key"
stand_in = lambda upload: types.SimpleNamespace(
    upload=upload, identity=fetch.identity, label=fetch.label,
    find=lambda artist, title, length: (asked.append("search"), {"id": "another1234"})[1],
    find_known=lambda video, *a: (asked.append("named"), {"id": video})[1],
    download=lambda entry, work: (made.__setitem__("downloaded", entry["id"]), "/nowhere.opus")[1])
p._process = lambda artist, title, duration, audio, record, dest, work, clock, youtube=None, only=None: made.update(dest=dest, only=only, ids=youtube["ids"]) or {"path": dest}
for there in (True, False):
    asked.clear(); made.clear()
    prep_mod.fetch = stand_in(lambda video, there=there: {"id": video} if there else None)
    p.song("A", "T", 200, record={}, force=True, video="madefrom123", only=["words"], replaces="/old/tracks/old.json")
    if there:
        eq("redo: that very upload, by ID, no search", (asked, made["downloaded"], made["dest"], made["only"]), ([], "madefrom123", "/old/tracks/old.json", ["words"]))
    else:
        eq("redo with the upload gone: a search, and every stage", (asked, made["downloaded"], made["only"], made["dest"].endswith("tracks/key.json")), (["search"], "another1234", None, True))
asked.clear(); made.clear()
lrclib_find, prep_mod.lrclib.find = prep_mod.lrclib.find, lambda *a: {"plainLyrics": "x"}
p.song("A", "T", 200, record={}, force=True, only=["beats"], replaces="/old/tracks/old.json")
eq("redo with no upload written down: the same, rather than parts from other audio", (asked, made["only"], made["dest"].endswith("tracks/key.json")), (["search"], None, True))
prep_mod.lrclib.find = lrclib_find
asked.clear(); made.clear()
p.song("A", "T", 200, record={}, video="catalog1234")
eq("a video a catalog named is checked by name", (asked, made["ids"]), (["named"], ["catalog1234"]))
prep_mod._sidecar_tool, prep_mod.fetch = real
del p._process

# Beats, without the model: a tempo counted two ways
from swell_prep import rhythm
half = np.r_[np.arange(0, 16, 1.0), np.arange(16, 32, 0.5)]        # the same song counted at 60, then at 120
one = rhythm.one_tempo(half, half[::4])
eq("one tempo all through", (len(one), set(np.round(np.diff(one), 3))), (64, {0.5}))
double = np.r_[np.arange(0, 32, 0.5), np.arange(32, 48, 0.25)]
one = rhythm.one_tempo(double, np.r_[np.arange(0, 32, 2.0), np.arange(32, 48, 1.0)])
eq("and when it's counted twice too fast, on the beats", (set(np.round(np.diff(one), 3)), set(np.round(one % 0.5, 3))), ({0.5}, {0.0}))
# What the background does: a kick on every beat for four bars, half a bar of nothing, eight more bars, then silence. A lead plays five notes up from bar six on.
import base64, zlib
from swell_prep import cells, field, hearing, tracks
from swell_prep.lead import follow as lead_of
sr = hearing.RATE
tt = np.arange(sr * 32) / sr
gate = (tt < 8) | ((tt >= 9) & (tt < 25))
kick = 0.5 * np.exp(-(tt % 0.5) / 0.06) * np.sin(2 * np.pi * 55 * (tt % 0.5)) * gate
step = (tt // 0.5).astype(int)
lead = 0.2 * np.sin(2 * np.pi * 440 * 2 ** ((step % 5) * 3 / 12) * tt) * np.clip(np.minimum(tt % 0.5, 0.4 - tt % 0.5) / 0.01, 0, 1) * ((tt >= 13) & (tt < 25))
tune = (kick + lead).astype(np.float32)
s = hearing.hear(tune, np.arange(0, 25, 0.5), np.arange(0, 25, 2.0))
want = np.r_[np.arange(0.5, 8, 0.5), np.arange(9, 25, 0.5)]
eq("every kick is found, on time", max(np.abs(s["kick"][:, 0] - x).min() for x in want) < 0.012, True)
eq("and nothing else is one", max(np.abs(np.r_[0, want] - x).min() for x in s["kick"][:, 0]) < 0.012, True)
heard = [x[2] for x in s["notes"] if 13.4 < x[0] < 24.4]
eq("the lead's notes", (len(heard) >= 18, {round(x - 69) % 3 for x in heard}), (True, {0}))
lead = s["lead"]
eq("the lead's pitch, to a quarter tone", max(abs(lead["pitch"][round((t + 0.2) * 60)] - 30 - round(t * 2) % 5 * 6) for t in np.arange(13.5, 24.5, 0.5)) <= 1, True)
# The same kicks, and over them a saw: chopped six times a second, then held.
t9 = tt[:sr * 16]
saw = sum(np.sin(2 * np.pi * 523.25 * h * t9) / h for h in range(1, 12))
open_ = np.clip(np.minimum(t9 * 6 % 1, 0.55 - t9 * 6 % 1) * 30, 0, 1)
heard = lead_of(np.where(t9 < 8, saw * open_, saw) * 0.1 + kick[:sr * 16] * (t9 < 7.9) + kick[sr * 16:sr * 32] * (t9 > 8))
level, chop = heard["level"], np.interp(np.arange(16 * 60) / 60, t9, open_)
eq("a chopped lead goes up and down with every chop", np.corrcoef(level[60:420], chop[60:420])[0, 1] > 0.8, True)
eq("each one a hit", 34 <= ((heard["hit"][:, 0] > 1) & (heard["hit"][:, 0] < 7)).sum() <= 38, True)
eq("a held one stays up, whatever the kicks do", level[9 * 60:15 * 60].min() > 0.9, True)
# Slow drums: a kick every 2.4 s, over a chord that takes half a minute to get loud, stops for five seconds, and is back at once.
t9 = np.arange(sr * 55) / sr
grow = np.where(t9 < 33.6, np.minimum(t9 / 28, 1) ** 2, np.where(t9 < 38.4, 0.03, 1))
slow = 0.12 * grow * sum(np.sin(2 * np.pi * f * t9) for f in (220, 277, 330)) + 0.4 * np.exp(-(t9 % 2.4) / 0.06) * np.sin(2 * np.pi * 55 * (t9 % 2.4)) * ((t9 < 33.6) | (t9 >= 38.4))
cut = field.parts(hearing.hear(slow.astype(np.float32), np.arange(0, 55, 0.6), np.arange(0, 55, 2.4), [[0, 55]]))["cut"]
eq("a picture that grows stays the one it is, and a real change has a new one", [round(c, 1) for c in cut], [0, 33.6, 38.4])
eq("the band stopping", (s["on"][int(8.8 * 60)] < 0.2, s["on"][int(30 * 60)] < 0.05, s["on"][int(7.55 * 60)] > 0.8), (True, True, True))
moves = field.plan(s, 7)
eq("what the shader takes", {k: v.shape for k, v in moves.items()}, {k: (*x, 32 * 60) for k, x in {"bump": (10, 3), "shape": (10, 3), "base": (1, 3), "wave": (1, 4), "zoom": (1, 1), "lead": (1, 4), "there": (1, 1), "level": (1, 1), "swing": (1, 1)}.items()})
up = lambda t, k=slice(0, 5): moves["bump"][k, 2, round(t * 60)].max()
eq("a kick raises a hill at once, and it comes down again", (up(10.1) - up(9.96) > 1, up(10.1) - up(10.45) > 1), (True, True))
at = np.array([moves["lead"][0, :, round((t + 0.3) * 60)] for t in np.arange(17.5, 20, 0.5)])      # five notes up
eq("the lead's hill goes up a road with them, a step a note", (np.diff(at[:, 1]).min() > 0.01, np.hypot(*np.diff(at[:, :2], axis=0).T).min() > 0.05), (True, True))
eq("its head leads, its tail follows", np.hypot(*(moves["lead"][0, :2] - moves["lead"][0, 2:])[:, round(17.6 * 60)]) > 0.1, True)
eq("silence is still", float(np.abs(np.diff(np.concatenate([v.reshape(-1, v.shape[-1]) for v in moves.values()])[:, 28 * 60:])).max()) < 0.01, True)
again = field.plan(s, 7)
eq("the same song always looks the same", all(np.array_equal(again[k], moves[k]) for k in moves), True)
eq("another doesn't", np.abs(field.plan(s, 8)["wave"] - moves["wave"]).max() > 0.1, True)
kept = tracks.pack(moves, past=field.PAST)
eq("the shader gets the last quarter second of the lead", [kept["of"][k][3:] for k in ("level", "swing", "there")], [[16], [16], []])
raw = np.frombuffer(zlib.decompress(base64.b64decode(kept["data"])), np.uint8).reshape(2, -1)
raw = raw[0].astype(int) | raw[1].astype(int) << 8
back = np.cumsum(np.cumsum(((raw >> 1) ^ -(raw & 1)).reshape(-1, kept["frames"]), 1), 1)
row, off = 0, 0
for name, (count, numbers, size, *_) in kept["of"].items():
    off = max(off, np.abs(back[row:row + count * numbers] * size - moves[name].reshape(-1, kept["frames"])).max() / size)
    row += count * numbers
eq("the sidecar has it to half a step", (row, off < 0.51), (len(back), True))
# The same song as cells
moves = cells.plan(s, 7)
eq("what the cells' shader takes", {k: v.shape for k, v in moves.items()}, {k: (*x, 32 * 60) for k, x in {"cell_at": (12, 2), "cell_size": (12, 1), "cell_push": (12, 1), "cell_tone": (12, 2), "cell_cut": (5, 1), "cell_slit": (20, 3)}.items()})
eq("no names the hills have", set(moves) & set(field.plan(s, 7)), set())
up = lambda t, k=slice(0, 5): moves["cell_push"][k, 0, round(t * 60)].max()
eq("a kick pushes a cell at once, and lets go again", (up(10.1) > 3 * up(9.96), up(10.1) > 3 * up(10.45)), (True, True))
eq("silence is still for cells too", float(np.abs(np.diff(np.concatenate([v.reshape(-1, v.shape[-1]) for v in moves.values()])[:, 28 * 60:])).max()) < 0.01, True)
hue = moves["cell_tone"][:, 1]
eq("only the lead's cells get the second hue, and only while it plays", (hue[:7].max(), hue[:, 2 * 60:12 * 60].max() < 0.05, hue[:, 14 * 60:24 * 60].max(0).min() > 0.5), (0, True, True))
cell = lambda t: int(hue[:, round(t * 60)].argmax())
eq("a higher note has a higher cell", cell(15.3) < cell(16.3) < cell(17.3), True)
again = cells.plan(s, 7)
eq("and the same cells each time", all(np.array_equal(again[k], moves[k]) for k in moves), True)
for name, m, beats in (("silence", np.zeros(sr * 8), ()), ("silence with beats", np.zeros(sr * 8), np.arange(0, 8, 0.5)), ("a fifth of a second", tune[:sr // 5], ()),
                       ("one kick", np.r_[tune[:sr // 2], np.zeros(sr * 8)], ()), ("no beats", tune, ())):
    heard = hearing.hear(m.astype(np.float32), beats)
    moves = {**field.plan(heard, 1), **cells.plan(heard, 1)}
    eq(f"{name}: a plan all the same", all(np.isfinite(v).all() for v in moves.values()), True)
voice = np.r_[np.zeros(sr * 4), 0.3 * np.sin(tt[:sr * 3] * 1400), np.zeros(sr * 4)].astype(np.float32)
eq("when there's a voice", [[round(x) for x in y] for y in hearing.voiced(voice)], [[4, 7]])
real_fetch, models.fetch = models.fetch, lambda *a, **k: (_ for _ in ()).throw(RuntimeError("404"))
eq("no beat model: no beats, and no failure", p._beats(np.zeros(rhythm.SR, np.float32)), {"state": "none", "reason": "404"})
def answers(code):
    def fetch(*a, **k):
        raise urllib.error.HTTPError("u", code, "no", {}, None)
    return fetch
models.fetch = answers(404)
eq("the model gone from its host: no beats either", p._beats(np.zeros(rhythm.SR, np.float32))["state"], "none")
models.fetch = answers(503)
try:
    p._beats(np.zeros(rhythm.SR, np.float32))
    eq("the host down: raised, so it's tried again", None, "an error")
except urllib.error.HTTPError as e:
    eq("the host down: raised, so it's tried again", e.code, 503)
models.fetch = real_fetch

# A stage redone runs only the steps it's made from
ran, wrote = [], {}
real = (separate.load_audio, separate.separate, prep_mod._sidecar_tool, prep_mod._write_sidecar, p._core, p._beats)
separate.load_audio = lambda audio: np.zeros((2, separate.SR), np.float32)
separate.separate = lambda x, core, sung=None: (ran.append(sung or "separated"), x)[1]
prep_mod._sidecar_tool = lambda *a: ""
prep_mod._write_sidecar = lambda path, doc, only=None: wrote.update(doc=doc, only=only)
p._core = lambda: None
p._beats = lambda mix: (ran.append("beats"), {"state": "done", "rhythm": {}})[1]
p._process("A", "T", 1, "x", {}, os.path.join(d, "one.json"), d, {"t0": 0}, only=["beats"])
eq("beats alone: nothing separated", (ran, wrote["only"], "beats" in wrote["doc"]), (["beats"], ["beats"], True))
ran.clear()
# Words lrclib already has times for: they're given ends, and a line with a hole in it is timed again if that's heard better
sings = lambda *spans: np.concatenate([np.full((2, separate.SR), 0.2 if any(a <= t < b for a, b in spans) else 0, np.float32) for t in range(12)], 1)
separate.load_audio = lambda audio: sings((1, 3), (9, 11))
def by_hand(second, order="{start}{words}"):
    line = lambda words: "- text: 'x'\n" + order.format(start=f"  start_ms: {words[0][1]}\n", words="  words:\n" + "".join(f"  - text: '{w}'\n    start_ms: {t}\n" for w, t in words))
    return "version: '1.0'\nlines:\n" + line([("I''d ", 1000), ("go", 2000)]) + line(second) + "plain: |\n  x\n"
def redone(text):
    ran.clear()
    p._process("A", "T", 1, "x", {"hasWordSync": True, "lyricsfile": text}, os.path.join(d, "one.json"), d, {"t0": 0}, only=["words"])
    out = [list(zip(l["words"], l["starts"])) for l in prep_mod.hand_words(wrote["doc"]["lyrics"]["lyricsfile"])]
    return out, prep_mod.word_times(wrote["doc"]["lyrics"])
for order in ("{start}{words}", "{words}{start}"):
    lines, times = redone(by_hand([("so ", 9000), ("now", 10000)], order))
    eq("words timed by hand keep their starts, and end when the voice does", (ran, lines, [round(b, 1) for _, b in times]),
       (["separated"], [[("I'd ", 1), ("go", 2)], [("so ", 9), ("now", 10)]], [2, 3, 10, 11]))
wrapped = """lines:
- text: x
  words:
  - text: "run\\
      ning "
    start_ms: 1000
  - text: 'out
      now '
    start_ms: 2000
  - text: "a\\ b"
    start_ms: 3000
"""
eq("a word that wraps onto a second line", [l["words"] for l in prep_mod.hand_words(wrapped)], [["running ", "out now ", "a b"]])
real_time, asked, clearer = p._time_words, [], True
p._time_words = lambda wav, lines, loud: (asked.extend(l["t"] for l in lines) or [dict(l, better=clearer, words=[{"t": 9.2, "end": 9.5}, {"t": 9.5, "end": 10.1}, {"t": 10.1, "end": 11}]) for l in lines], {})
for order in ("{start}{words}", "{words}{start}"):
    lines, times = redone(by_hand([("so ", 4000), ("very ", 9000), ("now", 10000)], order))
    eq("a word over 4 s before the next: that line is timed again", (lines, times[2:]), ([[("I'd ", 1), ("go", 2)], [("so ", 9.2), ("very ", 9.5), ("now", 10.1)]], [(9.2, 9.5), (9.5, 10.1), (10.1, 11)]))
eq("and looked for where most of its words are", asked[:2], [1, 9])
moved = wrote["doc"]
eq("which text they came from is kept, whatever was moved", moved["made_by"]["source"], prep_mod.source_hash({"hasWordSync": True, "lyricsfile": by_hand([("so ", 4000), ("very ", 9000), ("now", 10000)], order)}))
eq("the extension makes the same", prep_mod.source_hash({"syncedLyrics": "x", "plainLyrics": "y"}), "2d711642b726b044")
prep_mod._write_json(prep_mod.stage_path("words", os.path.join(d, "one.json")), {"state": "done", "lyrics": moved["lyrics"], "made_by": {"origin": "lrclib word sync", "source": "theirs"}})
p._process("A", "T", 1, "x", {}, os.path.join(d, "one.json"), d, {"t0": 0}, only=["words"])
eq("and still is when lrclib isn't asked again", wrote["doc"]["made_by"]["source"], "theirs")
clearer = False
eq("unless its own times are heard as well", redone(by_hand([("so ", 4000), ("very ", 9000), ("now", 10000)]))[0][1], [("so ", 4), ("very ", 9), ("now", 10)])
heard = np.full((200, 2), -5.0)
heard[100, 0] = heard[110, 1] = 6.0
eq("heard better: where the labels score, by the words that are far apart",
   [force.better(heard, [[0], [1]], theirs, ours) for theirs, ours in (([3, 8.8], [8, 8.8]), ([8, 8.8], [3, 8.8]), ([8.2, 8.8], [8, 8.8]), ([3, 4], [5, 6]))], [True, False, False, False])
p._time_words, separate.load_audio = real_time, lambda audio: np.zeros((2, separate.SR), np.float32)
# The background alone, of a song whose words are timed: only where they're sung
one, plan = os.path.join(d, "one.json"), prep_mod.background
prep_mod.background = lambda *a: "planned"
timed = {"lyricsfile": prep_mod.lyricsfile("A", "T", 9, [{"t": 1, "end": 2, "text": "- oh: no", "words": [{"text": "- oh: ", "t": 1, "end": 1.4}, {"text": "no", "t": 1.5, "end": 2}]}])}
prep_mod._write_json(prep_mod.stage_path("words", one), {"state": "done", "lyrics": timed})
def separated(only, **k):
    ran.clear()
    p.keep_stems = k.get("keep", False)
    p._process("A", "T", 1, "x", {}, one, d, {"t0": 0}, only=only)
    p.keep_stems = False
    return [r for r in ran if r != "beats"]
eq("the background alone: where words are sung", separated(["analysis"]), [[(1.0, 1.4), (1.5, 2.0)]])
eq("and with the beats", separated(["analysis", "beats"]), [[(1.0, 1.4), (1.5, 2.0)]])
eq("the stem is kept, or its samples are looked for: all of it", (separated(["analysis"], keep=True), separated(["analysis", "samples"])), (["separated"], ["separated"]))
prep_mod._write_json(prep_mod.stage_path("words", one), {"state": "none"})
eq("no words: all of it", separated(["analysis"]), ["separated"])
prep_mod.background = plan
separate.load_audio, separate.separate, prep_mod._sidecar_tool, prep_mod._write_sidecar, p._core, p._beats = real
core = lambda x: x * 2
core.chunk = separate.SR
noise = np.random.default_rng(1).standard_normal((2, separate.SR * 5 + 99)).astype(np.float32)
whole, some = separate.separate(noise, core), separate.separate(noise, core, [(1.95, 2.5)])
eq("a chunk with a word, or within a tenth of a second of one, is as in a full run and the others have no voice",
   [bool((some[:, i * separate.SR:(i + 1) * separate.SR] == whole[:, i * separate.SR:(i + 1) * separate.SR]).all()) if some[:, i * separate.SR:(i + 1) * separate.SR].any() else None for i in range(6)],
   [None, True, True, None, None, None])
fed = []
core = lambda x: (fed.append(x), x * 2)[1]
core.chunk = separate.SR
eq("a song's last sliver is separated with what's before it, not alone in an empty chunk",
   (bool((separate.separate(noise, core) == noise * 2).all()), len(fed), bool((fed[-1] == noise[:, -separate.SR:]).all())), (True, 6, True))
made = iter([np.nan, 200, .1])
blows_up = lambda x: np.full_like(x, next(made))
blows_up.chunk = separate.SR
eq("a chunk the model blows up on has no voice", [float(v) for v in separate.separate(noise[:, :separate.SR * 3], blows_up)[0, ::separate.SR].round(2)], [0, 0, float(np.float32(.1).round(2))])
by_hand = "version: '1.0'\nlines:\n- text: 'I''d go: now'\n  start_ms: 500\n  end_ms: 9000\n  words:\n  - text: 'I''d '\n    start_ms: 500\n  - text: now\n    start_ms: 1200\nplain: |\n  I'd now\n"
eq("words timed by hand have no ends", prep_mod.word_times({"lyricsfile": by_hand}), [(0.5, 1.2), (1.2, 5.2)])
eq("a line without word times: none", prep_mod.word_times({"lyricsfile": by_hand.replace("plain:", "- text: and more\n  start_ms: 9500\n  end_ms: 9900\nplain:")}), None)

print("FAILED" if fails else "prep tests passed")
sys.exit(1 if fails else 0)
