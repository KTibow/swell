#!/usr/bin/env python3
"""A real-shaped library for looking at the song index: sidecars, artist walks, what was asked for and failures. Prints the artist list as JSON.
Usage: song-index-fixture.py DATA_ROOT CACHE_ROOT [real|long|empty|timing|find]"""
import base64, hashlib, json, os, random, subprocess, sys, time, unicodedata, re
data, cache = sys.argv[1], sys.argv[2]
mode = sys.argv[3] if len(sys.argv) > 3 else "real"
repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
T, A = f"{data}/swell/tracks", f"{cache}/swell/artists"
os.makedirs(T, exist_ok=True)
os.makedirs(A, exist_ok=True)
env = dict(os.environ, XDG_DATA_HOME=data, XDG_CACHE_HOME=cache)
noise = base64.b64encode(random.Random(1).randbytes(60000)).decode()


def key(a, t):
    return subprocess.run(["gjs", "-m", f"{repo}/src/helper/sidecar-key.js", a, t], capture_output=True, text=True, env=env).stdout.strip()


def sidecar(a, t, d, origin=None, album=None, rid=None, stats=None, samples=None, yid=None, lyr=True, inst=False, lines=None):
    m = {"artist": a, "title": t, "duration_s": d, "audio_s": d + 0.2}
    if rid:
        m["lrclib"] = {"id": rid, "artist": a, "title": t, "album": album}
    if yid:
        m["youtube"] = {"ids": [yid], "album": album}
    line = lambda i, a, b: f'  - text: "line {i} of {t}"\n    start_ms: {a:.0f}\n    end_ms: {b:.0f}\n' + (f'    words:\n      - text: "line"\n        start_ms: {a:.0f}\n        end_ms: {b:.0f}\n' if lines else "")
    y = 'version: "1.0"\nmetadata:\n  title: x\n  artist: x\nlines:\n' + "".join(line(i, a * 1000, b * 1000) for i, (a, b) in enumerate(lines or [(i * 4 + 2, i * 4 + 5.5) for i in range(12)]))
    doc = {"version": 1, "match": m, "made_by": {"separator": "HTD_11k", "asr": "cohere", **(stats or {}), **({"origin": origin} if origin else {})},
           "analysis": {"tracks": {"hz": 60, "frames": 4800, "of": {}, "data": noise}}}
    if inst:
        doc["lyrics"] = {"instrumental": True}
    elif lyr:
        doc["lyrics"] = {"lyricsfile": y}
    if samples is not None:
        doc["samples"] = samples
    with open(f"{T}/{key(a, t)}.json", "w") as f:
        json.dump(doc, f)


def hit(name, pack, verdict, score, base, slug, segs, tr=0, st=1.0, var=0, sup=None):
    u = hashlib.sha256(name.encode()).hexdigest()
    return {"name": name, "pack": pack, "provider": base, "url": f"https://splice.com/sounds/sample/{u}", "pack_url": f"https://splice.com/sounds/packs/{base}/{slug}/samples",
            "bpm": 128, "key": "am", "score": score, "verdict": verdict, "transpose": tr, "stretch": st, "song_bpm": 128, "segments": segs, "variants": var, "support": sup or []}


def norm(s):
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", unicodedata.normalize("NFKC", s).lower())).strip()


def walk(artist, songs, done=True):
    for s in songs:
        os.makedirs(f"{cache}/swell/blobs", exist_ok=True)
        with open(f"{cache}/swell/blobs/{s['blob']}.json", "w") as f:
            json.dump({"id": s["id"], "trackName": s["title"], "artistName": s["artist"], "albumName": s["album"], "duration": s["duration"], "instrumental": s["instrumental"], "hasWordSync": s["word"], "plainLyrics": f"words of {s['title']}" if s["plain"] else None, "syncedLyrics": f"[00:01.00] words of {s['title']}" if s["synced"] else None}, f)
    with open(f"{A}/{hashlib.sha256(norm(artist).encode()).hexdigest()}.json", "w") as f:
        json.dump({"artist": artist, "queue": [], "albums": [], "asked": 3, "songs": songs, "done": done, "walkedAt": 1793000000000}, f)


def L(i, a, alb, t, d, word=False, synced=True, plain=True, inst=False):
    return {"id": i, "blob": f"x{i}", "artist": a, "album": alb, "title": t, "duration": d, "instrumental": inst, "word": word, "synced": synced, "plain": plain}


def save(name, value):
    with open(f"{data}/swell/{name}", "w") as f:
        json.dump(value, f)


if mode == "file":
    # Real lrclib rows from a JSON file, {artist: [row, ...]}, from SWELL_FIXTURE_WALKS. Album lookups happen for real.
    rows = json.load(open(os.environ["SWELL_FIXTURE_WALKS"]))
    for name, songs in rows.items():
        walk(name, [{**r, "blob": "x"} for r in songs if name.lower() in r["artist"].lower()])
    print(json.dumps(list(rows)))
    sys.exit(0)

if mode == "empty":
    print("[]")
    sys.exit(0)
if mode == "long":
    r = random.Random(4)
    pre = "Velvet Paper Neon Quiet North Glass Hollow Static Lunar Marble Cedar Ember Salt Violet Wild Silver Low Sudden Winter Golden".split()
    suf = "Tide Hours Foxes Parade Motel Choir Kids Machine Ghosts Harbor Club Avenue Signal Season Garden".split()
    names = sorted({r.choice(pre) + " " + r.choice(suf) for _ in range(130)})
    for ni, n in enumerate(names):
        songs = []
        for al in range(r.randrange(1, 6)):
            for t in range(r.randrange(3, 14)):
                songs.append(L(100000 + ni * 1000 + al * 50 + t, n, f"Album {al + 1}", f"Song {al}-{t}", 120 + t * 7, word=r.random() < .1, synced=r.random() < .7))
        walk(n, songs)
    print(json.dumps(names))
    sys.exit(0)

if mode == "find":
    # Fifteen artists with 260 songs each, all of them on releases, and one song to look for near the end of one of them.
    r = random.Random(7)
    first = "Velvet Paper Neon Quiet Glass Hollow Static Lunar Marble Cedar Ember Salt Violet Silver Golden".split()
    second = "Tide Hours Foxes Parade Motel Choir Kids Machine Ghosts Harbor Avenue Signal Season Garden Window".split()
    names = [f"{a} {b}" for a, b in zip(first, r.sample(second, 15))]
    os.makedirs(f"{cache}/swell/albums", exist_ok=True)
    for ni, n in enumerate(names):
        songs, releases = [], []
        for al in range(20):
            tracks = []
            for t in range(13):
                title = "Kerosene Lantern" if (ni, al, t) == (12, 17, 6) else f"{r.choice(first)} {r.choice(second)} {al * 13 + t + 1}"
                tracks.append({"n": t + 1, "disc": 1, "title": title, "duration": 150 + t * 7})
                songs.append(L(200000 + ni * 1000 + al * 13 + t, n, f"{r.choice(first)} {al + 1}", title, 150 + t * 7, word=r.random() < .4, synced=r.random() < .8))
            releases.append({"title": f"{r.choice(second)} {al + 1}", "type": "album", "year": 2026 - al, "tracks": tracks})
        walk(n, songs)
        with open(f"{cache}/swell/albums/{hashlib.sha256(norm(n).encode()).hexdigest()}.json", "w") as f:
            json.dump({"at": time.time() * 1000, "artist": n, "ranked": True, "releases": releases}, f)
    print(json.dumps(names))
    sys.exit(0)

if mode == "timing":
    # What a card says about how its own words were timed. sung: the parts with singing, a line every 3.6 s. unsure: which of all those lines.
    def song(i, t, d, sung, unsure=None, origin="lrclib line sync + forced alignment"):
        lines = [(a + k * 3.6, a + k * 3.6 + 3.2) for a, n in sung for k in range(n)]
        stats = {} if unsure is None else {"sung_lines": len(lines), "unsure": [lines[k] for k in unsure]}
        sidecar("Velvet Tide", t, d, origin, "Low Water", 100 + i, stats, {"index": "x", "seconds": 1, "voiced": 0.5, "hits": []}, "aaaaaaaaaaa", lines=lines)
        return L(100 + i, "Velvet Tide", "Low Water", t, d, word="word" in origin)
    verses = [(14, 9), (58, 8), (101, 10), (152, 7)]
    walk("Velvet Tide", [
        song(1, "Every Line Heard", 203, verses, []),
        song(2, "A Few Unsure", 199, verses, [8, 20, 21, 30]),
        song(3, "Chopped Up", 213, verses, [0, 3, *range(9, 17), *range(27, 33)]),
        song(4, "Another Song's Words", 194, verses, [k for k in range(34) if k % 7 not in (2, 3)]),
        song(5, "Nothing Fits", 188, verses, range(34)),
        song(6, "Word Synced Already", 240, verses, origin="lrclib word sync"),
        song(7, "From Before", 196, verses),
    ])
    print('["Velvet Tide"]')
    sys.exit(0)

strong = {"index": "0b92fe4ba7631128", "seconds": 183, "voiced": 0.41, "hits": [
    hit("female_everything_chorus_wet_128_Am.wav", "Modern Pop Vocals", "STRONG", 7.42, "diva-samples", "modern-pop-vocals", [[15.2, 43.9], [102.1, 117.4]], 4, 0.97, 3, ["female_everything_verse_dry_128_Am.wav"]),
    hit("female_everything_verse_dry_128_Am.wav", "Modern Pop Vocals", "STRONG", 5.1, "diva-samples", "modern-pop-vocals", [[44.0, 59.2]], 4, 0.97, 1),
    hit("VOX_leadloop_midnight_Cmin_124.wav", "Midnight Toplines Vol. 2", "POSSIBLE", 2.61, "sample-magic", "midnight-toplines-2", [[73.0, 84.5]], -2, 1.02),
    hit("DBM_TR9_140_vocals_choir_loop_dangerous_grounds_Cmin.wav", "Tragico 9", "WEAK", 1.21, "dopeboyzmuzic", "tragico-9", [[12.0, 19.2]], 1, 0.91),
]}
weak_only = {"index": "0b92fe4ba7631128", "seconds": 171, "voiced": 0.33, "hits": [
    hit("fss_mjhv_120_vocal_adlib_wet_ooh_hooh_Em.wav", "Mandy Jones House Vocals Vol. 1", "WEAK", 1.42, "freshly-squeezed-samples", "mandy-jones-house-vocals-vol-1", [[88.0, 96.3]], -3, 1.06),
    hit("SNS_SSZ_vox_phrase_opera_call_reverb_F#m.wav", "Sunday Sessions with ZORA", "WEAK", 0.9, "sunday-supply", "sunday-sessions", [[30.1, 37.0]], 2),
]}
none = {"index": "0b92fe4ba7631128", "seconds": 150, "voiced": 0.5, "hits": []}

D = "Disphing"
sidecar(D, "href - inertia", 217, "lrclib line sync + alignment", "href", 3396226, {"sung_lines": 40, "unsure": []}, strong, "dQw4w9WgXcQ")
sidecar(D, "href - incentive", 217, "lrclib line sync + alignment", "href", 3396227, {"sung_lines": 40, "unsure": []}, weak_only, "aaaaaaaaaaa")
sidecar(D, "href - inadequate", 190, "lrclib word sync", "href", 3396228, {}, none, "bbbbbbbbbbb")
sidecar(D, "100% (feat. Tanger)", 201, "lrclib plain lyrics + alignment", "Pluck", 3396230, {"sung_lines": 40, "unsure": []}, None, "ccccccccccc")
sidecar(D, "voicemail interlude", 64, "transcribed: no lyrics on lrclib", None, None, {"heard": 41}, none, "ddddddddddd")  # an old transcript, which reads as no lyrics
sidecar(D, "dust", 188, None, None, None, {}, None, None)
sidecar(D, "drift (instrumental)", 240, None, "Pluck", 3396231, {}, none, "eeeeeeeeeee", inst=True)
walk(D, [
    L(3396226, D, "href", "href - inertia", 217), L(3396227, D, "href", "href - incentive", 217), L(3396228, D, "href", "href - inadequate", 190, word=True),
    L(3396232, D, "href", "href - integer", 203, word=True), L(3396233, D, "href", "href - iterate", 233), L(3396234, D, "href", "href - index", 175, synced=False),
    L(3396235, D, "href", "href - instance", 199, synced=False, plain=False),
    L(3396230, f"{D}, Tanger", "Pluck", "100% (feat. Tanger)", 201), L(3396236, D, "Pluck", "pluck", 180), L(3396237, D, "Pluck", "pick", 160), L(3396238, D, "Pluck", "strum", 222),
    L(3396239, D, None, "afterimage", 190), L(3396240, D, "afterimage", "afterimage", 190.5),
])
Q, F = [], []
Q.append({"artist": D, "title": "pluck", "duration": 180})
Q.append({"artist": D, "title": "pick", "duration": 160})
F.append({"artist": D, "title": "strum", "duration": 222, "group": D, "reason": "no matching audio", "detail": "", "at": 1793000000, "record": {"id": 3396238, "albumName": "Pluck"}})
F.append({"artist": D, "title": "href - iterate", "duration": 233, "group": D, "reason": "the worker stopped during this song, possibly out of memory", "detail": "", "at": 1793000000, "record": {"id": 3396233, "albumName": "href"}})
T2 = "Tanger"
sidecar(T2, "forever.", 136, "lrclib line sync + alignment", "Release", 4100001, {"sung_lines": 40, "unsure": []}, strong, "fffffffffff")
walk(T2, [L(4100001, T2, "Release", "forever.", 136), L(4100002, T2, "Release", "BAD NUMBER!", 180, word=True), L(4100003, T2, "Release", "seven", 144)], done=False)
walk("Nobody Yet", [])
# Only ever played: no walk, no list.
sidecar("Sia Marrow", "Glass Elevator Going Down Very Slowly (Extended Rehearsal Take With A Long Name)", 412, "lrclib line sync + alignment", "Rehearsals", 5100001, {"sung_lines": 40, "unsure": []}, None, "ggggggggggg")
save("played-songs.json", {"Mira Ost\nHarbour": {"artist": "Mira Ost", "title": "Harbour", "album": "Tidal", "length": 201, "video": "hhhhhhhhhhh"}})
save("plays.json", {"Mira Ost": 3, "Disphing": 41})
save("requests.json", Q)
save("failed.json", F)
save("prep-status.json", {"state": "working", "current": f"{D} - pluck", "stage": "separating", "pid": 1})
print(json.dumps([D, T2, "Nobody Yet"]))
