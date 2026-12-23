#!/usr/bin/env python3
"""python3 tests/prep_state_test.py — how the worker decides what's next, worked out from the disk through the real helper/lyrics-tool.js, and how it behaves during outages. No numpy or models: Prep is a stub."""
import io, json, os, shutil, subprocess, sys, tempfile, threading, time, types
from contextlib import redirect_stdout

d = tempfile.mkdtemp(prefix="swell-state-")
here = os.path.dirname(os.path.abspath(__file__))
src = os.path.normpath(os.path.join(here, "..", "src"))
os.environ.update(XDG_DATA_HOME=d, XDG_CACHE_HOME=d, XDG_CONFIG_HOME=os.path.join(d, "config"), GSETTINGS_BACKEND="keyfile", GSETTINGS_SCHEMA_DIR=os.path.join(d, "schemas"), SWELL_EXT_DIR=src)
os.makedirs(os.path.join(d, "schemas"))
shutil.copy(os.path.join(src, "schemas", "org.gnome.shell.extensions.swell.gschema.xml"), os.path.join(d, "schemas"))
subprocess.run(["glib-compile-schemas", os.path.join(d, "schemas")], check=True)
sys.path.insert(0, os.path.join(here, "..", "prep"))
from swell_prep import cli, failures, fetch, lrclib, state
from swell_prep.paths import data_dir
# Nothing here asks PyPI for a newer yt-dlp. The one test of that uses its own stand-in for uv.
real_refresh, fetch.refresh = fetch.refresh, lambda force=False: None

load_failed = lambda: [i for i in state._load_entries() if i.get("reason")]
fails = 0
def eq(name, got, want):
    global fails
    print(f"{'PASS' if got == want else 'FAIL'}  {name}" + ("" if got == want else f": {got!r} != {want!r}"), flush=True)
    fails += got != want

SCHEMA = "org.gnome.shell.extensions.swell"
def gsettings(key, value):
    subprocess.run(["gsettings", "set", SCHEMA, key, value], check=True)
def listed(*names):
    gsettings("artists", json.dumps(list(names)))
gsettings("prepare-artists-on", "true")
def fixture(what, name, value):
    subprocess.run(["gjs", "-m", os.path.join(here, "prep-fixture.js"), what, name, json.dumps(value)], check=True)
def catalog(artist, *albums, kind="album"):
    fixture("catalog", artist, [{"title": a, "type": kind, "year": 2020 - n, "tracks": [{"n": i + 1, "disc": 1, "duration": 200 + 5 * i, **({"title": t} if isinstance(t, str) else t)} for i, t in enumerate(ts)]} for n, (a, ts) in enumerate(albums)])
ids = iter(range(1000, 100000))
def rec(artist, title, duration=200, word=False, synced=False, plain=False, **more):
    return {"id": next(ids), "artistName": artist, "trackName": title, "albumName": "X", "duration": duration, "instrumental": False, "hasWordSync": word,
            "lyricsfile": f"version: {title}" if word else None, "syncedLyrics": f"[00:01.00] {title}" if synced else None, "plainLyrics": f"words of {title}" if plain else None, **more}
def key_tool(*args):
    return subprocess.run(["gjs", "-m", os.path.join(src, "helper", "sidecar-key.js"), "--", *args], capture_output=True, text=True, check=True).stdout.strip()
def sidecar(artist, title, duration, origin="lrclib line sync + alignment", record=None, audio=None):
    os.makedirs(data_dir("tracks"), exist_ok=True)
    path = data_dir("tracks", key_tool(artist, title) + ".json")
    m = {"artist": artist, "title": title, "duration_s": duration, "audio_s": audio or duration}
    if record and record.get("artistName"):
        m["lrclib"] = {"id": record.get("id"), "artist": record["artistName"], "title": record["trackName"], "album": record.get("albumName")}
    with open(path, "w") as f:
        json.dump({"version": 1, "match": m, **({"made_by": {"origin": origin}, "lyrics": {"lrc": "[00:01.00] x"}} if origin else {"made_by": {}})}, f)
    key_tool("link", path)
    return path

songs, videos, forced, given = [], {}, [], {}
class Prep:
    """Writes a real sidecar, by the real keys, or nothing could tell the song is done. audio_s says how the audio came out."""
    audio = None
    def __init__(self, *a, **k):
        pass
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        songs.append((title, record))
        videos[title] = video
        given[title] = kw
        if force:
            forced.append(title)
        origin = "lrclib word sync" if (record or {}).get("hasWordSync") else "lrclib line sync + alignment" if (record or {}).get("syncedLyrics") else "lrclib plain lyrics + alignment" if (record or {}).get("plainLyrics") else None
        return {"path": sidecar(artist, title, duration, origin, record, audio=Prep.audio)}
use = lambda cls: sys.modules.__setitem__("swell_prep.prep", types.SimpleNamespace(Prep=cls, fetch=fetch))
use(Prep)
args = types.SimpleNamespace(threads=1, separator="fast", keep_stems=False, max_disk_gb=2, pause=0, only_samples=False, artist=[], limit=50)
statuses = []
real_status = state.status
state.status = lambda **k: (statuses.append(k), real_status(**k))
cli.LYRIC_RETRY_BASE = 0.05
cli.MAX_SLEEP = 0.05
lrclib.find = lambda artist, title, duration=0: {"plainLyrics": "x"}
def work(a=None):
    with redirect_stdout(io.StringIO()):
        return cli._worker(a or args)
def reset():
    shutil.rmtree(os.path.join(d, "swell"), ignore_errors=True)
    songs.clear(); videos.clear(); forced.clear(); statuses.clear()
    use(Prep)
    Prep.audio = None
    listed()
    lrclib.find = lambda artist, title, duration=0: {"plainLyrics": "x"}
def up(**k):
    return lrclib.next_up(everything=True, **k)
def line(**k):
    return sorted((s for s in up(**k)["songs"] if "place" in s), key=lambda s: s["place"])
def titles(**k):
    return [s["title"] for s in line(**k)]
def done():
    return [s[0] for s in songs]
add = lambda artist, title, duration=200: state.add(artist, title, duration)

# Down, then back: the song waits and gets real lyrics. Long enough a wait that the next look lands inside it, however busy this computer is.
reset()
cli.LYRIC_RETRY_BASE = 3
add("A", "Waits")
fixture("walk", "A", [rec("A", "Has lyrics", plain=True)])
listed("A")
calls = []
def flaky(artist, title, duration=0):
    calls.append(title)
    if len(calls) < 3:
        raise lrclib.Outage("lrclib keeps failing")
    return {"plainLyrics": "real"}
lrclib.find = flaky
work()
eq("a song with its record doesn't wait for the outage", done()[0], "Has lyrics")
eq("the waiting one gets lrclib's lyrics in the end", songs[1], ("Waits", {"plainLyrics": "real"}))
eq("it tried lyrics again before anything else", calls, ["Waits"] * 3)
eq("while waiting, the status says waiting, not idle", any(s.get("state") == "waiting" and "until" in s for s in statuses), True)
eq("nothing left after", up()["count"], 0)
eq("nor anything waiting", state._load_entries(), [])
cli.LYRIC_RETRY_BASE = 0.05

# Stays down: a few tries, then it goes ahead without.
reset(); calls.clear()
def down(artist, title, duration=0):
    calls.append(title)
    raise lrclib.Outage("lrclib keeps failing")
lrclib.find = down
add("A", "Never")
work()
eq("gives up on lyrics after the tries", len(calls), cli.LYRIC_TRIES)
eq("and prepares it without, rather than losing the song", songs, [("Never", {})])

# lrclib really has nothing: no waiting at all.
reset(); calls.clear()
lrclib.find = lambda artist, title, duration=0: (calls.append(title), None)[1]
add("A", "Nothing there")
work()
eq("a real miss goes straight to preparing", (songs, calls), ([("Nothing there", {})], ["Nothing there"]))

# Everyone's own songs, then features, then remixes. One place at a time across artists, and at the same place the song missing words first.
reset()
fixture("walk", "One", [rec("One", "remix (Remix)", word=True), rec("Other, One", "feature", word=True), rec("One", "plain own", plain=True), rec("One", "synced own", synced=True), rec("One", "word own", word=True)])
fixture("walk", "Two", [rec("Two", "t own"), rec("Two", "t remix (Remix)")])
listed("One", "Two")
eq("each artist in order, spread fairly", titles(), ["t own", "word own", "synced own", "plain own", "feature", "t remix (Remix)", "remix (Remix)"])
add("Played", "now")
eq("a song you just played goes first", titles()[0], "now")
add("Played", "now")
eq("no duplicate added", titles().count("now"), 1)
sidecar("One", "word own", 200)
eq("turns hold when worked out again: One had theirs, so Two is next", titles()[1:3], ["t own", "synced own"])
gsettings("prepare-artists-on", "false")
eq("the artists switch off leaves only what was asked for", titles(), ["now"])
gsettings("prepare-artists-on", "true")

# A removed sidecar comes back as next with no other action, its aliases still there.
reset()
catalog("S", ("Seasons", ["SEASONS", "WINTER"]))
listed("S")
path = sidecar("S", "SEASONS", 200)
sidecar("S", "WINTER", 205)
eq("both prepared: nothing next", titles(), [])
os.unlink(path)
eq("removed: next, with no search and no other action", up()["next"]["title"], "SEASONS")
work()
eq("and it's prepared again", done(), ["SEASONS"])

# A newly listed artist, with the catalog there: no search.
reset()
catalog("New", ("Debut", ["first", "second"]))
eq("not listed: nothing", titles(), [])
lrclib.walk = lambda names: (_ for _ in ()).throw(AssertionError("no search should run"))
listed("New")
eq("listed: the discography is there", titles(), ["first", "second"])
# And taken off the list: gone, and prepared files stay.
kept = sidecar("New", "first", 200)
listed()
eq("a removed artist's songs drop out", titles(), [])
eq("their prepared file stays", os.path.exists(kept), True)
eq("and still reads as prepared", key_tool("find", "New", "first", "200"), kept)

# A store dropping a track: an unprepared one just goes, and a prepared one isn't touched.
reset()
catalog("Drop", ("A", ["kept", "gone", "made"]))
listed("Drop")
made = sidecar("Drop", "made", 210)
eq("before", titles(), ["kept", "gone"])
catalog("Drop", ("A", ["kept"]))
eq("an unprepared track with no listing anywhere disappears", titles(), ["kept"])
eq("a prepared one stays on disk", os.path.exists(made), True)

# Album order, remixes after originals, and the discography's video.
reset()
catalog("E", ("Album", [{"title": "track 1", "video": "vid1"}, {"title": "track 2 (Remix)"}, {"title": "track 3"}]), ("Older", ["old one"]))
fixture("walk", "E", [rec("E", "from lrclib", word=True), rec("E", "lrclib remix (Remix)", word=True), rec("E", "track 3", 210, plain=True)])
listed("E")
eq("albums in track order, lrclib-only after them, and no remix before an original", titles(), ["track 1", "track 3", "old one", "from lrclib", "track 2 (Remix)", "lrclib remix (Remix)"])
eq("lrclib's listing joins the track", [s["listing"]["id"] is not None for s in line() if s["title"] == "track 3"], [True])
work()
eq("the catalog's video gets used", (videos["track 1"], videos["track 3"]), ("vid1", None))
eq("the listing's lyrics get used", [r for t, r in songs if t == "track 3"][0]["plainLyrics"], "words of track 3")
eq("nothing is prepared twice", sorted(done()), sorted(set(done())))
before = len(songs)
work()
eq("nothing left to do when run again", len(songs), before)
eq("not even by another listing of a prepared song", up()["count"], 0)

# Audio that came out longer than its listing still counts as that listing's song.
reset()
catalog("L", ("A", ["long"]))
listed("L")
Prep.audio = 240
work()
eq("audio far off its listing: prepared once", done(), ["long"])

# A success that doesn't show on disk can't go round for ever.
reset()
class Forgetful(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        songs.append((title, record))
        return {"path": "nowhere"}
use(Forgetful)
catalog("G", ("A", ["lost"]))
listed("G")
work()
eq("prepared once, and set aside", (done(), [i["title"] for i in load_failed()]), (["lost"], ["lost"]))

# Only the best of what's beyond the discography, under the limit, and the limit doesn't move as songs get done.
reset()
catalog("Lim", ("A", ["c1", "c2"]))
fixture("walk", "Lim", [rec("Lim", "e0", plain=True), rec("Lim", "e1", word=True), rec("Lim", "e2", synced=True), rec("Lim", "e3", plain=True)])
listed("Lim")
eq("extras after the discography, best lyrics first, up to the limit", titles(limit=4), ["c1", "c2", "e1", "e2"])
eq("the discography is exempt from it", titles(limit=1), ["c1", "c2"])
sidecar("Lim", "e1", 200)
eq("a prepared extra still counts, so the next one isn't let in; its own better lyrics go last", titles(limit=4), ["c1", "c2", "e2", "e1"])

# The worker waits while a search runs, and doesn't report done.
reset()
cli.SEARCH_POLL = 0.02
def fake_search():
    with state.searching():
        time.sleep(4)
        add("S", "found late")
        time.sleep(1)
t = threading.Thread(target=fake_search)
# flock is per open file, so a thread stands in for the other process here.
t.start(); time.sleep(0.05)
work()
t.join()
eq("the worker waits for a song the search finds later", done(), ["found late"])
eq("said looking, not idle, in between", statuses[0]["state"], "looking")
eq("idle only at the end", statuses[-1]["state"], "idle")
eq("search_running sees a finished search", state.search_running(), False)

# A search failing midway: what it found stays known, and no one is told "no songs".
reset()
def broken(names):
    yield {"type": "songs", "artist": "Mid", "songs": [["Mid", "kept"]]}
    raise RuntimeError("lyrics-tool walk exited with 1")
lrclib.walk = broken
a = types.SimpleNamespace(names=["Mid", "Never"], limit=50, yt=False)
with redirect_stdout(io.StringIO()):
    code = cli._artists(a)
eq("failing midway exits non-zero", code, 1)
res = state.load_results()
eq("unfinished, not empty", (res["Mid"]["pending"], res["Mid"]["found"], res["Never"]["pending"], res["Never"]["found"]), (True, 1, True, 0))

# What yt-dlp finds goes where next can see it.
reset()
lrclib.walk = lambda names: iter([{"type": "artist", "artist": "Yt", "done": True}])
fetch_real = (fetch.have_ytdlp, fetch.artist_uploads)
fetch.have_ytdlp = lambda: True
fetch.artist_uploads = lambda artist: [{"artist": artist, "title": "on youtube", "duration": 180}]
with redirect_stdout(io.StringIO()):
    code = cli._artists(types.SimpleNamespace(names=["Yt"], limit=50, yt=True))
fetch.have_ytdlp, fetch.artist_uploads = fetch_real
listed("Yt")
eq("a yt-dlp find comes up next", (code, titles()), (0, ["on youtube"]))

# Both processes writing at once.
reset()
writer = '''
import sys
sys.path.insert(0, sys.argv[1])
from swell_prep import state
first = int(sys.argv[2])
for i in range(first, first + 30):
    state.add("Many", str(i), 1)
    if i % 3 == 0:
        state.finish({"artist": "Many", "title": str(i), "duration": 1})
    else:
        state.touch({"artist": "Many", "title": str(i), "duration": 1}, crashes=1)
'''
root = os.path.join(here, "..", "prep")
ps = [subprocess.Popen([sys.executable, "-c", writer, root, str(n * 100)]) for n in range(4)]
eq("all writers finish", [p.wait() for p in ps], [0] * 4)
want = {str(n * 100 + i) for n in range(4) for i in range(30) if (n * 100 + i) % 3}
eq("no song lost, and finished ones stay gone", {i["title"] for i in state.load_requests()}, want)
eq("nor a count", {i["title"] for i in state._load_entries()}, want)

# Failures: per song goes on the list with its reason, and the worker moves on.
reset()
class Failing(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        raise errors[title]
use(Failing)
errors = {"none": fetch.NoMatch("no matching audio"), "bad": ValueError("this file won't decode\nmore"), "good": fetch.NoMatch("download failed: Video unavailable")}
catalog("Disphing", ("A", list(errors)))
listed("Disphing")
statuses.clear()
eq("per-song failures: the worker carries on", work(), 0)
got = {i["title"]: i["reason"] for i in load_failed()}
eq("reasons in plain words", got, {"none": "no matching audio", "bad": "this file won't decode", "good": "download failed: Video unavailable"})
eq("details kept", "Traceback" in load_failed()[0]["detail"], True)
eq("a failed song stays out", titles(), [])
eq("a search doesn't bring it back, nor does worker running again", (work(), titles()), (0, []))
add("Disphing", "none", 200)
eq("nor playing it", titles(), [])
add("Disphing", "none", 300)
eq("another length of it does come in", [(s["title"], s["duration"]) for s in line()], [("none", 300)])
state._save_requests([])
eq("Try again brings them back", (state.retry_failed(), sorted(titles()), load_failed()), (3, ["bad", "good", "none"], []))
eq("without the reason attached", any("reason" in i for i in line()), False)
errors["played fails"] = ValueError("played badly")
add("P", "played fails")
listed()
state._save_entries([])
work()
eq("a played song that fails is off the requests", (state.load_requests(), [i["title"] for i in load_failed()]), ([], ["played fails"]))
state.retry_failed()
eq("and Try again asks for it again", [i["title"] for i in state.load_requests()], ["played fails"])

# Lengths only lrclib claims: YouTube's no is the end of it, with no failures and no stopping the worker, however many are in a row.
reset()
class NoUploads(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        if duration != 200:
            raise fetch.NoUpload("no matching audio")
        return super().song(artist, title, duration, audio, record, force, video)
use(NoUploads)
catalog("L", ("A", ["tune"]))
fixture("walk", "L", [rec("L", "tune", duration=d, synced=True) for d in (260, 290, 320, 350)])
listed("L")
eq("made-up lengths: the worker carries on", work(), 0)
eq("only the real one was prepared", done(), ["tune"])
eq("none of them failed", load_failed(), [])
eq("and none come back", titles(), [])
add("L", "tune", 290)
eq("unless it's played at that length", [(s["title"], s["duration"]) for s in line()], [("tune", 290)])
state._save_requests([])

# Nothing on YouTube for a real song: an answer, not a failure. However many in a row, the worker carries on, and they come back later.
class Gone(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        if title.startswith("gone"):
            raise fetch.NoUpload("no matching audio")
        return super().song(artist, title, duration, audio, record, force, video)
reset()
use(Gone)
catalog("G", ("A", [f"gone {i}" for i in range(6)] + ["here"]))
listed("G")
add("P", "gone played", 1)
eq("six in a row with nothing on YouTube: the worker carries on", work(), 0)
eq("and gets to the song that's there", done(), ["here"])
eq("none of them failed", load_failed(), [])
eq("no stop", any(s.get("state") == "blocked" for s in statuses), False)
held = {i["title"]: i for i in state._load_entries()}
eq("each waits to be looked for again", sorted(t for t, i in held.items() if i.get("no_audio") and i.get("recheck_at")), sorted([f"gone {i}" for i in range(6)] + ["gone played"]))
eq("a played one sooner", held["gone played"]["recheck_at"] - held["gone played"]["at"], cli.NO_AUDIO_RECHECK_PLAYED)
eq("the rest in a month", held["gone 0"]["recheck_at"] - held["gone 0"]["at"], cli.NO_AUDIO_RECHECK)
eq("meanwhile they're not what's next", titles(), [])
eq("a played one stays asked for", [i["title"] for i in state.load_requests()], ["gone played"])
eq("Try again doesn't search for them again", (state.retry_failed(), titles()), (0, []))
state._save_entries([{**i, "recheck_at": 1} for i in state._load_entries()])
eq("once due, they come back", sorted(titles()), sorted([f"gone {i}" for i in range(6)] + ["gone played"]))

# A run of them is also what a broken search looks like, so it's checked against a song the search found before.
def known(title):
    path = sidecar("K", title, 180)
    with open(path) as f:
        doc = json.load(f)
    doc["match"]["youtube"] = {"ids": ["vid" + title]}
    with open(path, "w") as f:
        json.dump(doc, f)
real_find = fetch.find
asked = []
def finds(ok):
    def find(artist, title, duration):
        asked.append(title)
        if not ok:
            raise fetch.NoUpload("no matching audio")
        return {"id": "x"}
    return find
reset()
known("old one"); known("older one")
use(Gone)
catalog("G", ("A", [f"gone {i}" for i in range(7)]))
listed("G")
fetch.find = finds(True)
eq("the search still finds what it found before: carry on", work(), 0)
eq("checked after 3, then after 6", len(asked), 2)
eq("against a prepared song", asked[0] in ("old one", "older one"), True)
reset()
known("old one"); known("older one")
use(Gone)
catalog("G", ("A", [f"gone {i}" for i in range(7)]))
listed("G")
asked.clear()
fetch.find = finds(False)
eq("it doesn't any more: stop", work(), 3)
eq("as yt-dlp not working", (statuses[-1]["state"], statuses[-1]["kind"]), ("blocked", "ytdlp"))
eq("both known songs tried before deciding", len(asked), 2)
eq("the misses from the broken search don't stick", (state._load_entries(), len(titles())), ([], 7))
fetch.find = real_find

# A search that comes back empty, or with no lengths, is yt-dlp or YouTube changing, not no matching audio.
real_search = fetch._search
for name, found in (("nothing", []), ("no lengths", [{"title": "x", "channel": "Y"}] * 8)):
    fetch._search = lambda q, *a, found=found: iter(found)
    try:
        fetch.find("Y", "song", 200)
        eq(f"{name}: raises", False, True)
    except failures.YtdlpFailed:
        eq(f"{name}: yt-dlp not working", True, True)
fetch._search = lambda q, *a: iter([{"title": "other thing", "channel": "Z", "duration": 200}] * 8)
try:
    fetch.find("Y", "song", 200)
except fetch.NoUpload:
    eq("results that don't fit are no matching audio", True, True)
fetch._search = real_search

# Audio that's already prepared, under another name.
reset()
path = sidecar("L", "real", 100)
with open(path) as f:
    doc = json.load(f)
doc["match"]["youtube"] = {"ids": ["vid12345678"]}
with open(path, "w") as f:
    json.dump(doc, f)
key_tool("link", path)
eq("the same video is the same song", key_tool("same-audio", "vid12345678", "L", "real (Paused)", "98"), path)
eq("and now reads as prepared", key_tool("find", "L", "real (Paused)", "98"), path)
eq("a listing far off its length isn't", (key_tool("same-audio", "vid12345678", "L", "other", "170"), key_tool("find", "L", "other", "170")), ("", ""))
eq("an ID that looks like options is only an ID", key_tool("same-audio", "-ODFVbWTlCI", "L", "other", "94"), "")
eq("another video isn't", key_tool("same-audio", "othervideo1", "L", "other", "94"), "")

# The list stays whole however many fail, or an old failure would come back.
reset()
state._save_entries([{"artist": "Z", "title": str(i), "duration": 1, "reason": "x", "detail": "y"} for i in range(state.DETAILS_KEPT + 5)])
add("Z", "0", 1)
eq("the oldest failure still holds", titles(), [])
eq("only its traceback went", "detail" in load_failed()[0], False)

# Environment: one stop, nothing burned.
reset()
errors = {t: failures.SetupFailure("word timing: no build for this computer") for t in ("a", "b", "c")}
for t in errors:
    add("X", t, 1)
use(Failing)
eq("setup failure stops the worker", work(), 3)
eq("every song still to do", len(titles()), 3)
eq("none counted as failed", load_failed(), [])
eq("one clear status", (statuses[-1]["state"], statuses[-1]["kind"]), ("blocked", "setup"))

# The helper itself failing is a stop too, not a crash loop.
reset()
real_next = lrclib.next_up
lrclib.next_up = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("lyrics-tool next exited with 1"))
eq("no way to work out what's next: one stop", (work(), statuses[-1]["kind"]), (3, "setup"))
lrclib.next_up = real_next

# Network, a certificate error included: waits, then carries on, and no song is failed.
reset()
cli.NETWORK_PAUSE = 0.01
class Flaky(Prep):
    tries = 0
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        Flaky.tries += 1
        if Flaky.tries == 1:
            raise OSError("[SSL: CERTIFICATE_VERIFY_FAILED] self-signed certificate in certificate chain")
        if Flaky.tries == 2:
            raise OSError("Temporary failure in name resolution")
        return super().song(artist, title, duration, audio, record, force, video)
use(Flaky)
add("N", "kept", 1)
eq("network trouble doesn't end the worker", work(), 0)
eq("the song is prepared after", done(), ["kept"])
eq("not failed", load_failed(), [])
paused = [s for s in statuses if s.get("kind") == "network"]
eq("said so, as network", (len(paused), paused[0]["state"]), (2, "paused"))

# Held back and coming round again, a song keeps its real lyrics, not the summary kept with its counts.
reset()
kept = rec("N", "with lyrics", plain=True)
fixture("walk", "N", [kept])
listed("N")
Flaky.tries = 0
use(Flaky)
work()
eq("the listing's lyrics survive a network wait", songs[0][1]["plainLyrics"], "words of with lyrics")

# The same unknown error on song after song isn't about the songs.
reset()
use(Failing)
errors = {str(i): RuntimeError("same thing broke") for i in range(6)}
for t in errors:
    add("R", t, 1)
eq("repeated errors stop the work", work(), 3)
eq("stopped early, with the rest still to do", (len(load_failed()), len(titles())), (cli.SAME_ERROR_STOP, 6 - cli.SAME_ERROR_STOP))
eq("reported as repeated", statuses[-1]["kind"], "repeated")

# yt-dlp failing isn't "no matching audio", and setup-models fails as setup.
real_run = fetch._run
fetch._run = lambda args, timeout=600: types.SimpleNamespace(returncode=1, stdout="", stderr="ERROR: [youtube] something changed\nmore")
try:
    list(fetch._search("x"))
    eq("yt-dlp failing raises", False, True)
except failures.YtdlpFailed as e:
    eq("yt-dlp failing is its own error", failures.classify(e)["kind"], "ytdlp")
fetch._run = lambda args, timeout=600: types.SimpleNamespace(returncode=1, stdout="", stderr="ERROR: Unable to download: <urlopen error [SSL: CERTIFICATE_VERIFY_FAILED]>")
try:
    list(fetch._search("x"))
except failures.YtdlpFailed as e:
    eq("a certificate error counts as network", failures.classify(e)["kind"], "network")
fetch._run = real_run
# Seen in a log: a match found, then a 403. Through a real process, with uv's warning in the way.
import stat
stub = os.path.join(d, "yt-dlp-stub")
open(stub, "w").write('#!/bin/sh\necho "warning: something uv has to say" >&2\necho "ERROR: unable to download video data: HTTP Error 403: Forbidden" >&2\nexit 1\n')
os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
real_ytdlp, fetch._ytdlp = fetch._ytdlp, lambda: [stub]
try:
    fetch.download({"id": "x"}, d)
    eq("download failing raises", False, True)
except fetch.NoMatch as e:
    eq("only yt-dlp's own error line", str(e), "download failed: unable to download video data: HTTP Error 403: Forbidden")
    eq("a 403 is network trouble, not no matching audio", failures.classify(e)["kind"], "network")
fetch._ytdlp = real_ytdlp
eq("a video that's gone is about the song", failures.classify(fetch.NoMatch("download failed: Video unavailable"))["scope"], "song")

class Forbidden(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        if title == "blocked":
            raise fetch.NoMatch("download failed: unable to download video data: HTTP Error 403: Forbidden")
        return super().song(artist, title, duration, audio, record, force, video)
reset()
cli.SAME_ERROR_STOP = 3
use(Forbidden)
add("F", "blocked", 1)
add("F", "fine", 1)
eq("a 403 doesn't end the worker", work(), 0)
eq("the next song still gets its turn", done(), ["fine"])
eq("it retries before giving up", sum(1 for s in statuses if s.get("kind") == "network"), cli.NETWORK_TRIES - 1)
eq("one song that never works ends up listed, with the real reason", [(i["title"], i["reason"]) for i in load_failed()], [("blocked", "kept failing: download failed: unable to download video data: HTTP Error 403: Forbidden")])

# To the back of the line: a deferred song waits behind the others, and doesn't lose its place to a timer that's passed.
reset()
for t in ("first", "second"):
    add("B", t, 1)
state.defer({"artist": "B", "title": "first", "duration": 1}, network_tries=1)
eq("deferred goes behind", titles(), ["second", "first"])
state.defer({"artist": "B", "title": "second", "duration": 1}, network_tries=1)
eq("and takes turns with the next one", titles(), ["first", "second"])
state.defer({"artist": "B", "title": "first", "duration": 1}, not_before=time.time() + 60)
state.defer({"artist": "B", "title": "second", "duration": 1}, not_before=time.time() + 90)
got = up()
eq("waiting: none is next, and it says when", (got["next"], got["count"], got["due"] > time.time()), (None, 2, True))

# A block: it pauses, stays on the list, and carries on.
reset()
real_pause = cli.BLOCK_PAUSE
cli.BLOCK_PAUSE = 0.01
class Pushy(Prep):
    tries = 0
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        Pushy.tries += 1
        if Pushy.tries == 1:
            raise fetch.Blocked("confirm you're not a bot")
        return super().song(artist, title, duration, audio, record, force, video)
use(Pushy)
add("B", "pushed back", 1)
work()
eq("a block pauses, and the same song is tried after", (done(), any(s.get("state") == "paused" for s in statuses), load_failed()), (["pushed back"], True, []))
cli.BLOCK_PAUSE = real_pause

# The size cap stops it, and asked for songs stay.
reset()
add("C", "big", 1)
small = types.SimpleNamespace(**{**vars(args), "max_disk_gb": -1})
eq("over the cap: stops, and nothing's prepared", (work(small), statuses[-1]["state"], done(), titles()), (0, "stopped", [], ["big"]))

# Stages: the worker says where each song is.
class Staged(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        self.stage("downloading")
        return super().song(artist, title, duration, audio, record, force, video)
reset()
use(Staged)
add("S", "t", 1)
out = io.StringIO()
with redirect_stdout(out):
    cli._worker(args)
eq("stages in the log", "S - t\n  finding lyrics\n  downloading\n" in out.getvalue(), True)
eq("stages in the status", [s.get("stage") for s in statuses if s.get("stage")], ["finding lyrics", "downloading"])
eq("the count in the status", [s.get("queued") for s in statuses if s.get("stage")], [1, 1])

# A worker dying mid-song: the song is set aside on the third time, and only that song.
reset()
catalog("O", ("A", ["big", "fine"]))
listed("O")
state.status(state="working", current="O - big", song={"artist": "O", "title": "big", "duration": 200, "group": "O"})
with redirect_stdout(io.StringIO()):
    cli._crashed(None); cli._crashed(None)
eq("still next after two", titles(), ["big", "fine"])
eq("in place, and counted", line()[0]["crashes"], 2)
with redirect_stdout(io.StringIO()):
    cli._crashed(None)
eq("set aside on the third", (titles(), [i["reason"] for i in load_failed()]), (["fine"], ["the worker stopped during this song, possibly out of memory"]))
state.status(state="stopped", cap=2)
eq("status says whose it is", json.load(open(state.state_path("prep-status.json")))["pid"], os.getpid())

# A model is checked on the way in, and a song needs no network once it's here.
from swell_prep import models
import hashlib, urllib.error
blob = b"model bytes"
models.MODELS = {"m": {"revision": "r", "sha256": hashlib.sha256(blob).hexdigest(), "layout": {}}, "cut": {"revision": "r", "sha256": "0" * 64, "layout": {}}}
models._open = lambda url: io.BytesIO(blob)
path, _ = models.fetch("m", log=lambda m: None)
eq("model: downloaded whole", open(path, "rb").read(), blob)
try:
    models.fetch("cut", log=lambda m: None)
    eq("model: a wrong checksum fails", "no error", "")
except RuntimeError as e:
    eq("model: a wrong checksum fails", str(e), f"cut-{'0' * 16}.onnx: checksum mismatch")
eq("model: and leaves nothing", [f for f in os.listdir(os.path.dirname(path)) if f.startswith("cut")], [])
def offline(url):
    raise urllib.error.URLError("Temporary failure in name resolution")
models._open = offline
eq("no network, model already here: still fine", models.fetch("m", log=lambda m: None)[0], path)

class Loads(Prep):
    def load_all(self):
        print("loading")
use(Loads)
with redirect_stdout(io.StringIO()):
    eq("setup-models exits 0 when it loads", cli._setup_models(types.SimpleNamespace(separator="fast", threads=1)), 0)
use(Prep)

# A sample search for a song that's already prepared.
reset()
os.makedirs(data_dir(), exist_ok=True)
sc = os.path.join(d, "song.json")
with open(sc, "w") as f:
    json.dump({"match": {"artist": "A", "title": "Asked", "duration_s": 100}}, f)
add("B", "Other", 50)
eq("asked for: on the list", state.add_samples(sc), True)
eq("asked for: goes first", up()["next"]["title"], "Asked")
eq("asked for twice: once", (state.add_samples(sc), up()["count"]), (False, 2))
eq("only-samples skips the rest", lrclib.next_up(only_samples=True)["next"]["job"], "samples")
asked = []
class Finds(Prep):
    def samples_for(self, path):
        asked.append(path)
        if len(asked) > 1:
            raise ValueError("the upload is gone")
        return {"path": path, "hits": 2, "seconds": 3}
use(Finds)
only = types.SimpleNamespace(**{**vars(args), "only_samples": True})
eq("only-samples stops when they're done", work(only), 0)
eq("it did the search, for that sidecar", asked, [sc])
eq("the other song is still to do", titles(), ["Other"])
state.add_samples(sc)
work(only)
eq("a failed search says why", [(i["title"], i["job"], i["reason"]) for i in load_failed() if i.get("job")], [("Asked", "samples", "the upload is gone")])
state.add_samples(sc)
eq("asking again clears the failure", [i for i in load_failed() if i.get("job")], [])
use(Prep)

# Rebuilding: better lyrics on lrclib, after everything unprepared, through the normal checks.
reset()
listed("U")
word = rec("U", "better", word=True)
path = sidecar("U", "better", 200, "transcribed: no lyrics on lrclib")
fixture("walk", "U", [word, rec("U", "new one", plain=True)])
eq("in the same line, after everything unprepared", titles(), ["new one", "better"])
half = sidecar("U", "half", 100, None)
eq("a prepared song without its stages: only those stages, and after the ones on a list when it isn't on one", (titles(), line()[1]["redo"]), (["new one", "half", "better"], ["words", "analysis", "beats"]))
os.remove(half)
work()
eq("it gets prepared again, with that listing and replacing the file", (done(), forced), (["new one", "better"], ["better"]))
eq("in the same place", json.load(open(path))["match"]["lrclib"]["id"], word["id"])
eq("and nothing further: the listing it was built from can't do it twice", up()["count"], 0)

def rank(origin, *records, built=None):
    """How many rebuilds of U - song, which is prepared at 200 s from origin, these listings make."""
    reset()
    listed("U")
    path = sidecar("U", "song", 200, origin, built)
    fixture("walk", "U", list(records))
    return sum(s.get("file") == os.path.basename(path) for s in line())
TRANSCRIBED = "transcribed: no lyrics on lrclib"
LINE = "lrclib line sync + alignment"
eq("line over transcribed", rank(TRANSCRIBED, rec("U", "song", synced=True)), 1)
eq("word over line", rank(LINE, rec("U", "song", word=True)), 1)
eq("plain doesn't beat line", rank(LINE, rec("U", "song", plain=True)), 0)
eq("plain over nothing recorded", rank("", rec("U", "song", plain=True)), 1)
eq("another version doesn't count", rank(TRANSCRIBED, rec("U", "song (Remix)", word=True)), 0)
eq("nor another length", rank(TRANSCRIBED, rec("U", "song", 260, word=True)), 0)
eq("nor another artist", rank(TRANSCRIBED, rec("Someone Else", "song", word=True)), 0)
eq("nor lyrics running past the end", rank(TRANSCRIBED, rec("U", "song", syncedLyrics="[09:00.00] x")), 0)
same = rec("U", "song", synced=True)
eq("nor the listing it was built from, whatever came of that", rank(TRANSCRIBED, same, built=same), 0)
eq("a better one after that does", rank(LINE, same, rec("U", "song", word=True), built=same), 1)
reset()
listed("U")
sidecar("U", "unlisted artist's", 200, TRANSCRIBED)
listed()
fixture("walk", "U", [rec("U", "unlisted artist's", word=True)])
eq("an artist off the list gets none", up()["count"], 0)

reset()
listed("V")
path = sidecar("V", "stays", 200, "transcribed: no lyrics on lrclib")
before = open(path).read()
fixture("walk", "V", [rec("V", "stays", synced=True)])
errors = {"stays": ValueError("the download broke")}
use(Failing)
work()
eq("a failed rebuild leaves the old file", open(path).read(), before)
eq("and isn't tried again until Try again", up()["count"], 0)
state.retry_failed()
eq("which brings it back", up()["count"], 1)

# A rebuild coming out at another length is a new file, and the old one goes only then.
reset()
listed("V")
path = sidecar("V", "moved", 200, "transcribed: no lyrics on lrclib")
fixture("walk", "V", [rec("V", "moved", synced=True)])
class Moved(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        new = path[:-5] + "-205.json"
        with open(new, "w") as f:
            json.dump({"version": 1, "match": {"artist": artist, "title": title, "duration_s": duration, "lrclib": {"id": record["id"]}}, "made_by": {"origin": "lrclib line sync + alignment"}}, f)
        key_tool("link", new)
        songs.append((title, record))
        return {"path": new}
use(Moved)
work()
eq("one song, one file", (os.path.exists(path), os.path.exists(path[:-5] + "-205.json"), up()["count"]), (False, True, 0))


# The search: what it costs, and what it says when it comes up empty.
fetch.GAP_S = 0
calls = []
def fake_run(table):
    def run(args, timeout=600):
        url = args[-1]
        calls.append(url)
        for key, out in table.items():
            if key in url:
                if isinstance(out, str):
                    return types.SimpleNamespace(returncode=1, stdout="", stderr=out)
                return types.SimpleNamespace(returncode=0, stdout=json.dumps(out), stderr="WARNING: [youtube] No supported JavaScript runtime could be found\n")
        raise AssertionError(f"not expected: {url}")
    return run
music = {"entries": [{"id": "song1234567", "title": "incentive"}, {"id": "other123456", "title": "intuit"}, {"id": "remix123456", "title": "incentive (ravarcheon Remix)"}]}
art = {"id": "song1234567", "title": "incentive", "track": "incentive", "channel": "Disphing - Topic", "artists": ["Disphing"], "duration": 217}
fetch._run = fake_run({"music.youtube.com": music, "song1234567": art})
eq("an art track at this length ends the search: Music's list and one look", (fetch.find("Disphing", "incentive", 217)["id"], len(calls)), ("song1234567", 2))
eq("songs in Music's list that are another title or version aren't looked at", any("other123456" in c or "remix123456" in c for c in calls), False)
calls.clear()
fetch._run = fake_run({"music.youtube.com": music, "song1234567": {**art, "duration": 230},
                       "ytsearch": {"entries": [{"id": "video123456", "title": "Disphing - incentive (Official Video)", "channel": "Disphing", "duration": 260}]}})
try:
    fetch.find("Disphing", "incentive", 217)
    eq("nothing fits: raises", False, True)
except fetch.NoUpload as e:
    shown = ['Searched YouTube for "Disphing incentive", 217 s', "YouTube Music songs: 3 results", '"intuit": another title', "another version (remix)",
             '"incentive" by Disphing - Topic, 230 s: 230 s, not 217', "YouTube search: 1 results, 1 with a length", "260 s, not 217", "No supported JavaScript runtime"]
    eq("nothing fits: the detail says what was searched, what came back, and why each was passed over", [x for x in shown if x not in e.detail], [])
    eq("and the nearest miss, for the Songs page", e.closest, '"incentive" by Disphing - Topic, 230 s')
fetch._run = fake_run({"music.youtube.com": "ERROR: [youtube:tab] something changed", "ytsearch": {"entries": [{"id": "x1234567890", "title": "x", "channel": "Y"}]}})
try:
    fetch.find("Disphing", "incentive", 217)
    eq("nothing usable: raises", False, True)
except fetch.SearchEmpty as e:
    eq("nothing usable: the detail says what each step got", ["YouTube Music songs: failed: [youtube:tab] something changed" in e.detail, "YouTube search: 1 results, 0 with a length" in e.detail], [True, True])
    eq("and it still stops as yt-dlp", failures.classify(e)["kind"], "ytdlp")
    eq("the copy button gets that first, then where", failures.details(e, "Traceback (most recent call last): ...").startswith("Searched YouTube"), True)
calls.clear()
fetch._run = fake_run({"music.youtube.com": {"entries": []}, "ytsearch": {"entries": [{"id": "song1234567", "title": "incentive", "channel": "Disphing - Topic"}]}, "song1234567": art})
eq("a listing with no lengths: the likely ones are looked at in full", fetch.find("Disphing", "incentive", 217)["id"], "song1234567")
calls.clear()
fetch._run = fake_run({"song1234567": art})
eq("an upload a listing named, that fits: one look and no search", (fetch.find_known("song1234567", "Disphing", "incentive", 217)["id"], len(calls)), ("song1234567", 1))
calls.clear()
fetch._run = fake_run({"song1234567": {**art, "duration": 300}, "music.youtube.com": {"entries": []}, "ytsearch": {"entries": [{**art, "id": "other123456"}]}})
eq("one that doesn't fit: a search", fetch.find_known("song1234567", "Disphing", "incentive", 217)["id"], "other123456")
own = {**art, "id": "own12345678", "channel": "Disphing", "description": "Provided to YouTube by DistroKid", "duration": 219}
fetch._run = fake_run({"music.youtube.com": {"entries": [{"id": "own12345678", "title": "incentive"}]}, "own12345678": own,
                       "ytsearch": {"entries": [{"id": "lyrics12345", "title": "Disphing - incentive (Lyrics)", "channel": "Someone", "duration": 217}]}})
eq("the release on the artist's own channel, over someone's lyric video nearer in length", fetch.find("Disphing", "incentive", 217)["id"], "own12345678")
# What yt-dlp makes of a removed video when it's told not to mind missing formats: a page with nothing on it, and no error.
bare = lambda why: lambda args, timeout=600: types.SimpleNamespace(returncode=0, stdout=json.dumps({"id": "gone1234567", "title": "youtube video #gone1234567"}),
                                                                   stderr=f"WARNING: [youtube] {why}\nWARNING: No video formats found!\n")
real_subprocess, real_ytdlp = fetch.subprocess, fetch._ytdlp
fetch._run, fetch._ytdlp = real_run, lambda: ["yt-dlp"]
def says(why):
    fetch.subprocess = types.SimpleNamespace(run=lambda cmd, **kw: bare(why)(cmd))
    try:
        return fetch.upload("gone1234567")
    except fetch.Blocked:
        return "blocked"
eq("a removed upload is gone", says("Video unavailable. This video has been removed by the uploader"), None)
eq("being turned away isn't", says("Sign in to confirm you’re not a bot"), "blocked")
fetch.subprocess, fetch._ytdlp = real_subprocess, real_ytdlp
fetch._run = real_run

# One search with nothing usable, while searches for songs found before still work: that song's answer, not a broken yt-dlp.
class Odd(Prep):
    def song(self, artist, title, duration, audio=None, record=None, force=False, video=None, **kw):
        if title == "odd":
            raise fetch.SearchEmpty("YouTube's search came back with nothing usable", 'Searched YouTube for "G odd", 200 s')
        return super().song(artist, title, duration, audio, record, force, video, **kw)
for works in (True, False):
    reset()
    known("old one")
    use(Odd)
    catalog("G", ("A", ["odd", "fine"]))
    listed("G")
    fetch.find = finds(works)
    code = work()
    if works:
        eq("nothing usable for one song, with the search working: the work carries on", (code, done()), (0, ["fine"]))
        eq("that song is Not on YouTube, not failed", ([i["title"] for i in state._load_entries() if i.get("no_audio")], load_failed()), (["odd"], []))
        eq("and the row can say how many", statuses[-1].get("no_audio"), 1)
    else:
        eq("with the search not finding what it found before either: stop", (code, statuses[-1]["kind"]), (3, "ytdlp"))
        eq("with what came back behind the copy button", statuses[-1]["detail"].startswith('Searched YouTube for "G odd"'), True)
fetch.find = real_find

# A song played from YouTube: that upload, looked at first.
reset()
state.add("P", "played", 200)
state.add("P", "played", 200, "abcdefghijk")
eq("asked for again with its video: one request, with the video", [i.get("video") for i in state.load_requests()], ["abcdefghijk"])
work()
eq("and the worker gets it", videos["played"], "abcdefghijk")

# yt-dlp's finds for an artist the stores don't know: each with its video, and good for a week.
reset()
lrclib.walk = lambda names: iter([{"type": "artist", "artist": "Yt", "done": True}])
searched = []
fetch.have_ytdlp = lambda: True
fetch.artist_uploads = lambda artist: (searched.append(artist), [{"artist": artist, "title": "on youtube", "duration": 180, "video": "uploadid123"}])[1]
for _ in range(2):
    with redirect_stdout(io.StringIO()):
        cli._artists(types.SimpleNamespace(names=["Yt"], limit=50, yt=True))
fetch.have_ytdlp, fetch.artist_uploads = fetch_real
eq("searching again within the week doesn't ask YouTube again", searched, ["Yt"])
eq("and what it found still counts", state.load_results()["Yt"]["found"], 1)
listed("Yt")
eq("the song comes with the upload it was found as", line()[0].get("video"), "uploadid123")
work()
eq("so preparing it starts from that upload", videos["on youtube"], "uploadid123")
reset()
os.makedirs(os.path.join(d, "swell"), exist_ok=True)
with open(os.path.join(d, "swell", "uploads.json"), "w") as f:
    json.dump({"Old": [{"artist": "Old", "title": "from before dates", "duration": 180}]}, f)
listed("Old")
eq("a file from before searches were dated still reads", titles(), ["from before dates"])

# A rebuild is made from the upload the song was made from, and says so.
reset()
listed("U")
path = sidecar("U", "rebuilt", 200, "transcribed: no lyrics on lrclib")
with open(path) as f:
    doc = json.load(f)
doc["match"]["youtube"] = {"ids": ["madefrom123"]}
with open(path, "w") as f:
    json.dump(doc, f)
fixture("walk", "U", [rec("U", "rebuilt", synced=True)])
work()
eq("a rebuild gets its own upload, and replaces, which marks it as that upload", (videos["rebuilt"], given["rebuilt"].get("replaces")), ("madefrom123", path))

# PyPI down: yt-dlp is the copy uv already has, and that isn't yt-dlp failing.
uv_stub = os.path.join(d, "uv-stub")
asks = os.path.join(d, "uv-asks")
open(uv_stub, "w").write(f'#!/bin/sh\necho "$*" >> {asks}\ncase "$*" in *--offline*) [ -e {d}/have-copy ] && {{ echo 2026.10.26; exit 0; }};; esac\n'
                         'echo "error: Failed to fetch: https://pypi.org/simple/yt-dlp/" >&2\necho "  Caused by: HTTP status server error (503 Service Unavailable)" >&2\nexit 2\n')
os.chmod(uv_stub, 0o755)
os.environ["SWELL_UV"] = uv_stub
open(os.path.join(d, "have-copy"), "w").close()
fetch.refresh = real_refresh
fetch._refreshed_at = 0
out = io.StringIO()
with redirect_stdout(out):
    cmd = fetch._ytdlp()
    fetch._ytdlp()
eq("PyPI down: the copy uv has runs, offline", (cmd[:4], "couldn't check for a newer yt-dlp, so using 2026.10.26" in out.getvalue()), ([uv_stub, "tool", "run", "--offline"], True))
eq("and PyPI isn't asked again on the next run", sum("--offline" not in l for l in open(asks)), 1)
os.unlink(os.path.join(d, "have-copy"))
fetch._refreshed_at = 0
try:
    fetch._ytdlp()
    eq("no copy at all: raises", False, True)
except failures.YtdlpFailed as e:
    eq("no copy at all: network trouble, which waits and tries again", failures.classify(e)["kind"], "network")
del os.environ["SWELL_UV"]
fetch.refresh = lambda force=False: None

shutil.rmtree(d, ignore_errors=True)
sys.exit(1 if fails else 0)
