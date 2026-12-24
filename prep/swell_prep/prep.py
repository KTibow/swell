"""One song, start to finish: audio -> stems -> words -> sidecar. Idempotent: a song with a sidecar is skipped."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import wave

import numpy as np

from . import asr as asr_mod, cells, fetch, field, force, hearing, lrclib, models, rhythm, samples, separate, tracks
from .failures import SetupFailure, classify, first_line
from .paths import STAGES, cache_dir, data_dir, extension_dir

SEPARATORS = {"fast": "HTD_11k", "quality": "Voc_FT_litert"}
SIDECAR_VERSION = 1
DURATION_TOLERANCE = 1


def _sidecar_tool(*args):
    # The "--" keeps gjs from reading an ID or title that starts with a dash as its own options. See helper/args.js.
    r = subprocess.run(["gjs", "-m", os.path.join(extension_dir(), "helper", "sidecar-key.js"), "--", *args], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"Swell's own sidecar-key.js broke: {first_line(r.stderr)}")
    return r.stdout.strip()


def sidecar_path(artist, title):
    return data_dir("tracks", _sidecar_tool(artist, title) + ".json")


def _resample(x, sr_in, sr_out):
    r = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(sr_in), "-ac", "1", "-i", "-", "-ar", str(sr_out), "-f", "f32le", "-"],
                       input=np.ascontiguousarray(x, dtype=np.float32).tobytes(), capture_output=True, check=True)
    return np.frombuffer(r.stdout, np.float32)


def background(rest, voc, title, rhythm=None, lines=None):
    """What the background does all song long, ready for the sidecar. rest is the song without its voice, voc the voice alone, both mono.
    lines are the timed ones; without any, the voice itself says when someone sings."""
    beats = np.array((rhythm or {}).get("beats", []), float) / 1000
    sung = hearing.voiced(voc) if lines is None else [(l["t"], min(l["end"], l["t"] + 5.5)) for l in lines]
    heard = hearing.hear(rest, beats, beats[(rhythm or {}).get("downbeats", [])] if len(beats) else [], sung)
    # Which layouts it's dealt is up to its title, so a song looks the same wherever it's prepared.
    seed = sum(ord(c) for c in title.lower() if c.isalnum())
    return tracks.pack({**field.plan(heard, seed), **cells.plan(heard, seed)}, hearing.FPS, field.PAST)


def parse_lrc(text, duration):
    out = []
    for raw in (text or "").splitlines():
        tags = re.findall(r"\[(\d+):(\d+(?:\.\d+)?)\]", raw)
        body = re.sub(r"\[[^\]]*\]", "", raw).strip()
        for m, s in tags:
            out.append({"t": int(m) * 60 + float(s), "text": body})
    out.sort(key=lambda l: l["t"])
    for i, l in enumerate(out):
        l["end"] = out[i + 1]["t"] if i + 1 < len(out) else (duration or l["t"] + 8)
    return [l for l in out if l["text"]]


def lyricsfile(artist, title, duration, lines):
    # The Songs page reads the times off this layout: sungLines in src/lib/songIndex.js.
    ms = lambda t: int(round(t * 1000))
    y = ['version: "1.0"', "metadata:", f"  title: {json.dumps(title, ensure_ascii=False)}", f"  artist: {json.dumps(artist, ensure_ascii=False)}"]
    if duration:
        y.append(f"  duration_ms: {ms(duration)}")
    y.append("lines:")
    for l in lines:
        if l.get("t") is None:
            continue
        y += [f"  - text: {json.dumps(l['text'], ensure_ascii=False)}", f"    start_ms: {ms(l['t'])}"]
        if l.get("end") is not None:
            y.append(f"    end_ms: {ms(l['end'])}")
        ws = [w for w in l.get("words", []) if w.get("t") is not None]
        if ws:
            y.append("    words:")
            for w in ws:
                y += [f"      - text: {json.dumps(w['text'], ensure_ascii=False)}", f"        start_ms: {ms(w['t'])}", f"        end_ms: {ms(w['end'])}"]
    return "\n".join(y) + "\n"


def source_hash(record):
    """Which text a song's words were timed from, as sourceHash in core/sidecar.js has it: a listing can be edited and keep its ID."""
    text = (record.get("hasWordSync") and record.get("lyricsfile")) or record.get("syncedLyrics") or record.get("plainLyrics") or ""
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def word_times(lyrics):
    """[(start, end)] in seconds of every word in a words stage's lyrics, or None if they aren't timed by the word."""
    text = (lyrics or {}).get("lyricsfile") or ""
    out = []
    # A line of the song starts at the first item's indent, its words are deeper.
    first = re.search(r"^lines:\s*\n( *)- ", text, re.M)
    if not first:
        return None
    ms = lambda key, s: [int(x) / 1000 for x in re.findall(rf"^[ -]*{key}: *(\d+)", s, re.M)]
    for line in re.split(rf"^{first[1]}- ", text[first.start(1):], flags=re.M)[1:]:
        head, *words = re.split(r"^ +- ", line, flags=re.M)
        ends = ms("end_ms", head)
        words = [(t[0], (ms("end_ms", w) or [None])[0]) for w in words if (t := ms("start_ms", w))]
        if not words:
            if ms("start_ms", head) and re.match(r"text: *[^\s'\"]|text: *(['\"])(?!\1)", head):
                return None
            continue
        last = max(ends[0] if ends else words[-1][0] + 0.6, words[-1][0] + 0.15)
        nexts = [t for t, _ in words[1:]] + [last]
        out += [(t, end or min(n, t + 4)) for (t, end), n in zip(words, nexts)]
    return out or None


HOLE = 4.0      # seconds from a word to the next in its line: past that, the file may have slipped, and the line is checked


def _said(value):
    """The text a YAML value stands for. Wrapped lines are one with spaces between, or without when a line ends in a backslash."""
    s = re.sub(r"\s*\n\s*", " ", re.sub(r"\\\n\s*", "", value) if value[:1] == '"' else value).strip()
    if s[:1] == "'":
        return s[1:s.rindex("'")].replace("''", "'")
    if s[:1] != '"':
        return s
    # YAML has escapes that JSON doesn't.
    return json.loads(re.sub(r"\\(.)", lambda m: m[0] if m[1] in '"\\/bfnrtu' else "\\u00" if m[1] == "x" else m[1], s[:s.rindex('"') + 1]))


def hand_words(text):
    """The lines of a Lyricsfile that has word times: [{t, end, words, starts, slipped, row, rows}].
    row: where its start is written. rows: that per word, how far in it is, and whether it says when it ends."""
    at = re.search(r"^lines:\s*\n( *)- ", text, re.M)
    if not at:
        return []
    out, deep = [], len(at[1])
    for item in re.finditer(r"^( *)- .*(?:\n(?! *- ).*)*", text[at.start(1):], re.M):
        base, into = at.start(1) + item.start(), len(item[1]) + 2
        if into == deep + 2:
            out.append({"words": [], "starts": [], "row": None, "rows": []})
        # A line can say its start before its words or after them, and then it's in the last word's item.
        row = re.search(rf"^ {{{deep}}}[- ] start_ms: *(\d+)", item[0], re.M)
        out[-1]["row"] = (base + row.start(1), base + row.end(1)) if row else out[-1]["row"]
        start = re.search(r"^[ -]*start_ms: *(\d+)", item[0], re.M)
        if into > deep + 2 and start:
            # A long word can wrap onto more-indented lines.
            out[-1]["words"].append(_said(re.search(rf"^[ -]*text: *(.*(?:\n {{{into + 1},}}.*)*)", item[0], re.M)[1]))
            out[-1]["starts"].append(int(start[1]) / 1000)
            out[-1]["rows"].append((base + start.start(1), base + start.end(1), into, bool(re.search(rf"^ {{{into}}}end_ms:", item[0], re.M))))
    out = [l for l in out if l["words"]]
    for l, after in zip(out, out[1:] + [None]):
        # The end most of its words are at is where the line is.
        cut = next((k + 1 for k, (a, b) in enumerate(zip(l["starts"], l["starts"][1:])) if b - a > HOLE), 0)
        l["slipped"] = cut > 0
        l["t"] = l["starts"][cut if len(l["starts"]) > 2 * cut else 0]
        if after:
            l["end"] = max(after["starts"][0], l["t"] + 1)
    return out


def write_words(text, lines):
    """The Lyricsfile lines came from, with their words' starts and ends."""
    edits = []
    for l in lines:
        if l["slipped"] and l["row"]:
            edits.append((*l["row"], f"{round(l['starts'][0] * 1000)}"))
        for (a, b, indent, ended), start, end in zip(l["rows"], l["starts"], l["ends"]):
            edits.append((a, b, f"{round(start * 1000)}" + ("" if ended else f"\n{' ' * indent}end_ms: {round(end * 1000)}")))
    for a, b, new in sorted(edits, reverse=True):
        text = text[:a] + new + text[b:]
    return text


class Prep:
    def __init__(self, separator="fast", threads=2, keep_stems=False, log=print, stage=lambda s: None):
        self.sep_name = SEPARATORS[separator]
        self.threads, self.keep_stems, self.log = threads, keep_stems, log
        self.stage = stage
        self.core = None
        self.backend = None

    def _core(self):
        if not self.core:
            try:
                path, layout = models.fetch(self.sep_name, log=self.log)
                self.core = separate.make_core(path, layout, threads=self.threads)
            except Exception as e:
                raise SetupFailure(f"separation model: {first_line(e)}") from e
        return self.core

    def _asr(self):
        if not self.backend:
            try:
                self.backend = asr_mod.Cohere(threads=self.threads, log=self.log)
            except Exception as e:
                raise SetupFailure(f"word timing: {first_line(e)}") from e
        return self.backend

    def _beats(self, mix):
        """The beats stage: beats, or why there are none. A song still has its background without them, so the model being gone
        from where it's hosted stops nothing. The network being down stops this like any other download, and it's tried again."""
        self.stage("finding beats")
        try:
            path, _ = models.fetch("BeatThis_small0", log=self.log)
            found = rhythm.rhythm(_resample(mix, separate.SR, rhythm.SR), path, self.threads)
        except Exception as e:
            code = getattr(e, "code", 500)
            if classify(e)["kind"] == "network" and (code >= 500 or code == 429):
                raise
            self.log(f"no beats: {first_line(e)}")
            return {"state": "none", "reason": first_line(e)[:80]}
        return {"state": "done", "rhythm": found} if found else {"state": "none", "reason": "no beat"}

    def load_all(self):
        """Everything a song would otherwise fetch on first use, and proof that it runs here."""
        self.log(f"separation model {self.sep_name}")
        self._core()
        self.log("word timing with Cohere")
        backend = self._asr()
        with tempfile.TemporaryDirectory() as d:
            wav = os.path.join(d, "silence.wav")
            with wave.open(wav, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                w.writeframes(b"\0\0" * 16000)
            try:
                got = backend.scores(wav, backend.labels("la"))
            except Exception as e:
                raise SetupFailure(f"word timing: {first_line(e)}") from e
            # A runtime can run a model and still put out nothing useful, without an error.
            if not len(got) or not np.isfinite(got).all() or got.std() < 1e-3:
                raise SetupFailure("word timing: the speech model ran but its output is empty")

    def song(self, artist, title, duration=0, audio=None, record=None, force=False, video=None, only=None, replaces=None):
        """Returns a result dict. record: an lrclib record if the caller already has one. only: redo just these stages of the song at replaces."""
        # Listed another way, this song may already be done: the aliases know.
        existing = _sidecar_tool("find", artist, title, str(duration or 0))
        if existing and not force:
            return {"skipped": True, "path": existing}
        dest = replaces if only else sidecar_path(artist, title)
        clock = {"t0": time.process_time()}
        youtube = None
        work = tempfile.mkdtemp(prefix="prep-", dir=_ensure(cache_dir("work")))
        try:
            if record is None:
                self.stage("finding lyrics")
                record = lrclib.find(artist, title, duration)
            if audio is None:
                self.stage("searching YouTube")
                length = duration or (record or {}).get("duration") or 0
                entry = None
                if replaces:
                    # Made again: video is the upload this song was made from, and its ID says so better than any name could.
                    entry = fetch.upload(video) if video else None
                    if entry is None and only:
                        # Stages redone from other audio wouldn't line up with the ones kept, so all of it is done again, from whatever's there now.
                        self.log(f"its upload {video or '(never written down)'} is gone: preparing all of it again")
                        only, dest = None, sidecar_path(artist, title)
                        record = record or lrclib.find(artist, title, duration)
                if entry is None:
                    entry = fetch.find_known(video, artist, title, length) if video and not replaces else fetch.find(artist, title, length)
                # Another name for audio that's already done, like a listing someone's player mistitled. Minutes of CPU for the same words.
                same = None if force else _sidecar_tool("same-audio", entry["id"], artist, title, str(duration or length))
                if same:
                    return {"skipped": True, "path": same}
                self.stage("downloading")
                self.log(f"downloading {fetch.label(entry)}")
                audio = fetch.download(entry, work)
                youtube = fetch.identity(entry)
            return self._process(artist, title, duration, audio, record, dest, work, clock, youtube, only)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _samples(self, stem):
        """A song is worth having without them, so a problem here is logged and doesn't fail it."""
        self.stage("finding samples")
        try:
            return samples.match(stem, log=self.log)
        except Exception as e:
            self.log(f"samples: {first_line(e)}")
            return None

    def samples_for(self, path):
        """A song that's already prepared. Stems are deleted once a song is done, so unless this one was kept that means its audio and
        a separation again: the same upload if the sidecar knows it. Only the sidecar's samples change."""
        if not samples.index_ready():
            self.stage("downloading the sample index")
            samples.fetch_index(self.log)
        with open(path) as f:
            m = json.load(f)["match"]
        work = tempfile.mkdtemp(prefix="prep-", dir=_ensure(cache_dir("work")))
        try:
            stem = os.path.join(work, "stem.f32")
            kept = data_dir("stems", os.path.basename(path)[:-5] + ".vocals.flac")
            if os.path.exists(kept):
                samples.decode_stem(kept, stem)
            else:
                self.stage("searching YouTube")
                # The same upload, or the samples' times wouldn't be the song's. Only a song from before IDs were kept gets searched for.
                ids = (m.get("youtube") or {}).get("ids")
                entry = {"id": ids[0]} if ids else fetch.find(m["artist"], m["title"], m.get("audio_s") or m.get("duration_s") or 0)
                self.stage("downloading")
                audio = fetch.download(entry, work)
                x = separate.load_audio(audio)
                self.stage("separating")
                samples.write_stem(separate.separate(x, self._core()).mean(0), separate.SR, stem)
                del x
            self.stage("finding samples")
            found = samples.match(stem, log=self.log)
            _write_json(stage_path("samples", path), {"state": "done", "samples": found})
            return {"path": path, "hits": len(found["hits"]), "seconds": found["seconds"]}
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _time_words(self, wav, lines, loud, stamped=True):
        self.log("words with Cohere")
        backend = self._asr()
        labels = [[backend.labels(w) for w in l["words"]] for l in lines]
        used = sorted({i for line in labels for w in line for i in w})
        at = {i: k for k, i in enumerate(used)}
        labels = [[[at[i] for i in w] for w in line] for line in labels]
        scores = backend.scores(wav, used)
        # It loads in a second or two, and its half gigabyte would otherwise sit under the next song's separation.
        backend.close()
        self.backend = None
        out, stats = (force.force_lines if stamped else force.force_plain)(scores, labels, loud, lines)
        for l, ls in zip(out or [], labels):
            if "starts" in l:
                l["better"] = force.better(scores, ls, l["starts"], [w["t"] for w in l["words"]])
        return out, stats

    def _process(self, artist, title, duration, audio, record, dest, work, clock, youtube=None, only=None):
        cpu = {}
        # A stage redone runs the steps it's made from, and no others: beats come from the mix, and the rest from the separated vocals.
        doing = lambda *stages: not only or any(s in only for s in stages)
        mark = lambda k: cpu.__setitem__(k, time.process_time() - clock["t0"] - sum(cpu.values()))
        x = separate.load_audio(audio)
        actual = x.shape[-1] / separate.SR
        duration = duration or actual
        instrumental = bool(record and record.get("instrumental"))
        plain = (record or {}).get("plainLyrics")
        known = [] if instrumental else parse_lrc((record or {}).get("syncedLyrics"), duration)
        texts = [] if instrumental else [t.strip() for t in (plain or "").splitlines() if t.strip()]
        # The words' starts are already timed, by a person or a program: the file doesn't say which. Mostly they beat our own.
        by_hand = record["lyricsfile"] if (record or {}).get("hasWordSync") and record.get("lyricsfile") and not instrumental else None
        made_from = source_hash(record or {})
        if only and "words" in only and not by_hand:
            before = _read_stage("words", dest)
            if "word sync" in before.get("made_by", {}).get("origin", ""):
                by_hand, made_from = before["lyrics"]["lyricsfile"], before["made_by"].get("source")
        # With no lyrics, the song gets its visuals and none. The speech model used to write them itself, and too many of its lines were wrong.
        hand = hand_words(by_hand) if by_hand and doing("words") else []
        timing = doing("words") and (any(l["slipped"] for l in hand) if by_hand else bool(known or texts))
        beats = self._beats(x.mean(0)) if doing("beats") else None
        mark("beats")
        moves, stem16 = None, None
        wav = os.path.join(work, "asr.wav")
        if timing or hand or doing("analysis", "samples"):
            self.stage("separating")
            # For the background alone, the voice only has to go where there is one. Anything else made from the vocals needs them whole.
            sung = word_times(_read_stage("words", dest).get("lyrics")) if doing("analysis") and not doing("words", "samples") and not self.keep_stems else None
            self.log(f"separating {actual:.0f} s with {self.sep_name}{', where words are sung' if sung else ''}")
            voc = separate.separate(x, self._core(), sung).mean(0)
            mark("separate")
            # Everything the stems are needed for happens now, so they're not in memory alongside the ASR model.
            if timing:
                # Vocals plus a little of the rest: vocals-only was never better in testing, and worse on chopped vocals.
                ratio = float(os.environ.get("SWELL_ASR_BACKING", 0.25))
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(separate.SR), "-ac", "1", "-i", "-", "-ar", "16000", "-c:a", "pcm_s16le", wav],
                               input=np.clip(voc + ratio * (x.mean(0) - voc), -1, 1).astype(np.float32).tobytes(), check=True)
            if timing or hand:
                loud = force.loudness(voc, separate.SR)
            if doing("samples") and samples.index_ready():
                stem16 = os.path.join(work, "stem.f32")
                samples.write_stem(voc, separate.SR, stem16)
            if doing("analysis"):
                self.stage("planning the background")
                on = (beats or _read_stage("beats", dest)).get("rhythm")
                moves = background(x.mean(0) - voc, voc, title, on, known if known or instrumental else None)
            mark("background")
            if self.keep_stems:
                keep = data_dir("stems", os.path.basename(dest)[:-5] + ".vocals.flac")
                _ensure(os.path.dirname(keep))
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(separate.SR), "-ac", "1", "-i", "-", keep],
                               input=voc.astype(np.float32).tobytes(), check=True)
            del voc
        del x
        source, lines, stats = None, None, {}
        if by_hand:
            source, stats = {"lyricsfile": by_hand}, {"origin": "lrclib word sync"}
            if made_from:
                stats["source"] = made_from
            if hand:
                self.stage("timing words")
                force.end_words(hand, loud)
                if timing:
                    for l, ours in zip(hand, self._time_words(wav, [{k: l.get(k) for k in ("t", "end", "words", "starts")} for l in hand], loud)[0]):
                        l["slipped"] = l["slipped"] and ours["better"]
                        if l["slipped"]:
                            l["starts"], l["ends"] = ([w[k] for w in ours["words"]] for k in ("t", "end"))
                source, stats["ends"] = {"lyricsfile": write_words(by_hand, hand)}, "voice"
            mark("align")
        elif timing:
            self.stage("timing words")
            lines = [dict(l, words=force.words(l["text"])) for l in known or [{"text": t} for t in texts]]
            lines, stats = self._time_words(wav, lines, loud, stamped=bool(known))
            stats["origin"] = f"lrclib {'line sync' if known else 'plain lyrics'} + forced alignment"
            stats["source"] = made_from
            mark("align")
        found = self._samples(stem16) if stem16 else None
        mark("samples")
        doc = {"version": SIDECAR_VERSION,
               "match": _match(artist, title, duration, actual, record, youtube),
               "made_by": {"separator": self.sep_name, "asr": "cohere", "tool": "swell-prep 0.1", **stats},
               "analysis": {"tracks": moves}}
        if beats:
            doc["beats"] = beats
        if found:
            doc["samples"] = found
        if instrumental:
            doc["lyrics"] = {"instrumental": True}
        elif source:
            doc["lyrics"] = source
        elif lines:
            doc["lyrics"] = {"lyricsfile": lyricsfile(artist, title, duration, lines)}
        _ensure(os.path.dirname(dest))
        # Another cut of the same song, at another length: it gets its own file.
        if os.path.exists(dest) and not only:
            try:
                held = json.load(open(dest)).get("match", {})
                other = held.get("audio_s") or held.get("duration_s")
            except (OSError, ValueError):
                other = None
            if other and abs(other - actual) > DURATION_TOLERANCE:
                dest = f"{dest[:-5]}-{round(duration)}.json"
        _write_sidecar(dest, doc, only)
        _sidecar_tool("link", dest)
        return {"path": dest, "cpu_s": {k: round(v, 1) for k, v in cpu.items()}, "duration": round(actual, 1), **stats, "lines": lines}


def _write_json(path, doc):
    _ensure(os.path.dirname(path))
    tmp = path + ".part"
    with open(tmp, "w") as f:
        json.dump(doc, f, ensure_ascii=False)
    os.replace(tmp, path)


def stage_path(stage, path):
    return data_dir("stages", STAGES[stage], os.path.basename(path))


def _read_stage(stage, path):
    try:
        with open(stage_path(stage, path)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write_sidecar(path, doc, only=None):
    """The song's identity in tracks/, and a file for each stage in its own folder, so one can be measured or cleared across every song. Every stage gets a file
    that says what happened, because a missing one means something went wrong. only: just these stages, of a song that's already there. Docs: SIDECAR.md."""
    made_by = dict(doc.get("made_by", {}))
    timing = {k: made_by.pop(k) for k in ("origin", "source", "ends", "lyric_words", "matched", "sung_lines", "unsure", "heard") if k in made_by}
    if "lyrics" in doc:
        words = {"state": "done", "lyrics": doc["lyrics"], "made_by": timing}
    elif timing:
        # Which text was tried and how little of it matched, so the Songs page can say so, and it's tried again when the text changes.
        words = {"state": "none", "reason": "too few words matched the singing", "made_by": {k: v for k, v in timing.items() if k in ("origin", "source", "lyric_words", "matched")}}
    else:
        words = {"state": "none", "reason": "no lyrics to time"}
    analysis = {"state": "done", "analysis": doc.get("analysis")}
    found = {"state": "done", "samples": doc["samples"]} if "samples" in doc else {"state": "none", "reason": "no sample index, or it failed"}
    beats = doc.get("beats") or {"state": "none", "reason": "nobody looked"}
    for stage, part in (("words", words), ("analysis", analysis), ("beats", beats), ("samples", found)):
        if not only or stage in only:
            _write_json(stage_path(stage, path), part)
    if not only:
        _write_json(path, {"version": doc["version"], "match": doc["match"], "made_by": made_by})
    elif "words" in only and doc["match"].get("lrclib"):
        # Which listing the words came from, so they're not done again for the same one.
        with open(path) as f:
            song = json.load(f)
        song["match"]["lrclib"] = doc["match"]["lrclib"]
        song["made_by"] = {**song.get("made_by", {}), **{k: made_by[k] for k in ("offset", "placed") if k in made_by}}
        _write_json(path, song)


def _match(artist, title, duration, actual, record, youtube):
    """How this song gets found again. Everything past the first three is for that: see docs/SIDECAR.md."""
    m = {"artist": artist, "title": title, "duration_s": round(duration, 2), "audio_s": round(actual, 2)}
    if record and record.get("artistName") and record.get("trackName"):
        m["lrclib"] = {"id": record.get("id"), "artist": record["artistName"], "title": record["trackName"], "album": record.get("albumName")}
    if youtube:
        m["youtube"] = youtube
    return m


def _ensure(d):
    os.makedirs(d, exist_ok=True)
    return d


