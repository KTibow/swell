"""What can't be worked out from other files: songs asked for, and songs that failed or are waiting to try again. What to prepare next isn't
stored anywhere: helper/lyrics-tool.js derives it (core/prepWork.js) before each song. Every step is resumable because a finished song is a sidecar on disk."""
import contextlib
import fcntl
import json
import os
import time

from .paths import STAGES, cache_dir, data_dir

GB = 1024 ** 3
DETAILS_KEPT = 200
TIMERS = ("not_before", "lyric_tries", "network_tries", "crashes", "deferred")


def state_path(name):
    os.makedirs(data_dir(), exist_ok=True)
    return data_dir(name)


def song_key(i):
    """Which song this is. Length is part of it: two cuts share a name, and one failing says nothing about the other."""
    return i["artist"].lower(), i["title"].lower(), round(i.get("duration") or 0), i.get("job")


def _read(path, empty):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return empty


def _write(path, value):
    tmp = path + ".part"
    with open(tmp, "w") as f:
        json.dump(value, f, ensure_ascii=False)
    os.replace(tmp, path)


@contextlib.contextmanager
def _locked():
    with open(state_path("state.lock"), "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextlib.contextmanager
def searching():
    """Held for as long as a search runs. A crash lets go of it by itself."""
    with open(state_path("search.lock"), "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        yield


def search_running():
    with open(state_path("search.lock"), "a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True
        fcntl.flock(lock, fcntl.LOCK_UN)
        return False


def load_requests():
    return _read(state_path("requests.json"), [])


def _save_requests(items):
    _write(state_path("requests.json"), items)


def add(artist, title, duration, video=None):
    """A song you played. Whether it still needs preparing is worked out when its turn comes. video: the YouTube video it played from,
    which is looked at before any search, and is the very audio that plays next time."""
    it = {"artist": artist, "title": title, "duration": duration, **({"video": video} if video else {})}
    with _locked():
        cur = load_requests()
        held = next((i for i in cur if song_key(i) == song_key(it)), None)
        if held is None:
            _save_requests(cur + [it])
        elif video and not held.get("video"):
            _save_requests([{**i, "video": video} if i is held else i for i in cur])


def add_samples(path):
    """Asks for the samples of a song that's already prepared. It goes first, since someone is waiting for it, and asking again clears an
    earlier failure. Returns False if it's already asked for."""
    with open(path) as f:
        m = json.load(f)["match"]
    it = {"artist": m["artist"], "title": m["title"], "duration": m.get("duration_s") or 0, "job": "samples", "path": path}
    with _locked():
        _save_entries([i for i in _load_entries() if song_key(i) != song_key(it)])
        cur = load_requests()
        if any(song_key(i) == song_key(it) for i in cur):
            return False
        _save_requests([it] + cur)
    return True


def forget_requests(items):
    """Asked for, and prepared some other way since."""
    keys = {song_key(i) for i in items}
    with _locked():
        _save_requests([i for i in load_requests() if song_key(i) not in keys])


def search_status(**kw):
    """The same file the artist walk writes, which Settings reads."""
    os.makedirs(cache_dir(), exist_ok=True)
    _write(cache_dir("search-status.json"), {**kw, "updated": int(time.time())})


def load_results():
    """What the last search found per artist. The Settings row reads it, so it outlives Settings being closed."""
    return _read(state_path("artist-results.json"), {})


def save_results(results):
    _write(state_path("artist-results.json"), results)


def save_uploads(artist, songs):
    """What a yt-dlp search found for an artist the stores don't know, for the derived list to read, and when."""
    os.makedirs(cache_dir(), exist_ok=True)
    with _locked():
        _write(cache_dir("uploads.json"), {**_read(cache_dir("uploads.json"), {}), artist: {"at": int(time.time()), "songs": songs}})


def held_uploads(artist):
    """(songs, when) from this artist's last yt-dlp search, or (None, 0). Files from before searches were dated hold a bare list."""
    held = _read(cache_dir("uploads.json"), {}).get(artist)
    if isinstance(held, list):
        return held, 0
    return (held.get("songs"), held.get("at", 0)) if isinstance(held, dict) else (None, 0)


def _load_entries():
    return _read(state_path("failed.json"), [])


def _save_entries(items):
    # The list has to stay whole, or a failed song would come back. Only the old tracebacks go.
    cut = len(items) - DETAILS_KEPT
    _write(state_path("failed.json"), [{k: v for k, v in i.items() if k != "detail"} if n < cut else i for n, i in enumerate(items)])


def _entry(it, **fields):
    keep = {k: v for k, v in it.items() if k in ("artist", "title", "duration", "group", "tier", "album", "job", "path", "request", "video", *TIMERS)}
    if it.get("record"):
        keep["record"] = {k: it["record"].get(k) for k in ("id", "albumName")}
    return {**keep, **fields}


def _update_entry(it, **fields):
    with _locked():
        entries = _load_entries()
        rest = [i for i in entries if song_key(i) != song_key(it)]
        held = next((i for i in entries if song_key(i) == song_key(it)), {})
        _save_entries(rest + [{**_entry(it), **held, **fields}])


def defer(it, **fields):
    """Keeps a song on the list, behind the others."""
    _update_entry(it, **fields, deferred=time.time())


def touch(it, **fields):
    """Updates a song's retry counts, where it stands."""
    _update_entry(it, **fields)


def finish(it):
    """Done. Until this it's asked for still, so a killed worker picks the same song up again."""
    with _locked():
        _save_requests([i for i in load_requests() if song_key(i) != song_key(it)])
        _save_entries([i for i in _load_entries() if song_key(i) != song_key(it)])


def fail(it, reason, detail=""):
    """On the failed list, with why, and out of what's next until Try again."""
    with _locked():
        _save_requests([i for i in load_requests() if song_key(i) != song_key(it)])
        rest = [i for i in _load_entries() if song_key(i) != song_key(it)]
        kept = {k: v for k, v in _entry(it).items() if k not in TIMERS}
        _save_entries(rest + [{**kept, "reason": reason, "detail": detail[-2000:], "at": int(time.time())}])


def set_aside(it):
    """A length only lrclib claims, and YouTube has no such upload. Not a failure, so nothing shows, but no reason to search for it again either."""
    _update_entry(it, no_audio=True)


def no_audio(it, wait, closest=None):
    """YouTube has nothing of this name and length. That's an answer about the song, not a failure: nobody can fix it, so it isn't on the failed
    list and Try again doesn't search for it again. Uploads do turn up, so it comes back by itself at recheck_at. A request stays asked for.
    closest: the nearest miss in words, such as the same song at another length, which the Songs page shows."""
    now = time.time()
    with _locked():
        rest = [i for i in _load_entries() if song_key(i) != song_key(it)]
        kept = {k: v for k, v in _entry(it).items() if k not in TIMERS}
        _save_entries(rest + [{**kept, "no_audio": True, "at": int(now), "recheck_at": int(now + wait), **({"closest": closest} if closest else {})}])


def forget(items):
    """Drops what's held about these songs, as if they'd never been tried."""
    keys = {song_key(i) for i in items}
    with _locked():
        _save_entries([i for i in _load_entries() if song_key(i) not in keys])


def retry_failed():
    """Forgets every failure, which is all it takes to bring a derived song back. One that was asked for gets asked for again. Returns how many."""
    with _locked():
        entries = _load_entries()
        failed = [i for i in entries if i.get("reason")]
        have = {song_key(i) for i in load_requests()}
        back = [{k: v for k, v in i.items() if k in ("artist", "title", "duration", "job", "path", "video")} for i in failed if i.get("request") and song_key(i) not in have]
        _save_requests(load_requests() + back)
        _save_entries([i for i in entries if not i.get("reason")])
    return len(failed)


def status(**kw):
    _write(state_path("prep-status.json"), {"updated": int(time.time()), "pid": os.getpid(), "disk_bytes": disk_use(), **kw})


def usage():
    """Bytes per stage. The song files themselves are tiny and count under words."""
    size = lambda d: sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(d) for f in fs)
    out = {s: size(data_dir("stages", d)) for s, d in STAGES.items()}
    out["words"] += size(data_dir("tracks"))
    out["stems"] = size(data_dir("stems"))
    return out


def disk_use():
    return sum(usage().values())
