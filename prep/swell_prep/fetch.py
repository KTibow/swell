"""Finding and downloading a song's audio with the user's own yt-dlp. The matching rules earned their
place over tens of thousands of songs: duration alone isn't enough, a credited artist has to appear in the upload's
metadata, and an upload titled as another version is another recording unless the wanted title says so too.

What it costs, in yt-dlp runs, each one request to YouTube: an upload a catalog, a search or a player already named is one look, and then
the download. Otherwise YouTube Music's songs, a full look at each of those that could be this song by name, and only if none of them is
an art track at this length, a plain YouTube search. Every search keeps a Trace of what it asked and what came back, because "nothing
found" on its own tells whoever reads it nothing."""
import difflib
import json
import os
import re
import shutil
import subprocess
import time
import unicodedata
import urllib.parse

from .failures import YtdlpFailed, first_line

BLOCK = re.compile(r"confirm you.re not a bot|HTTP Error 429|Too Many Requests|rate.limit", re.I)
NOTHING = "No video formats found"
VERSION = re.compile(r"\b(remix|remake|rmx|live|commentary|mix|edit|bootleg|flip|vip|instrumental|acapella|a cappella|"
                     r"slowed|sped up|nightcore|cover|karaoke|demo|version|paused|reprise)\b", re.I)
SPLIT = re.compile(r"\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bwith\b|\band\b|/|;|\+)\s*", re.I)
DURATION_TOLERANCE = 2
# Further off than this and Swell doesn't play a song along with it. SAME_CUT_TOLERANCE_S in src/lib/sidecarFormat.js.
SAME_CUT = 1
# With no length to go on, anything song-length: not a 10-hour loop, nor a whole album in one upload.
SONG_LENGTH = (30, 1800)
# Between full looks at one video each, which is what YouTube's own pages would do.
GAP_S = 1.5
# The newest yt-dlp, since YouTube breaks old ones. Asking PyPI which that is costs a request per run, and PyPI being down would look like
# yt-dlp failing, so it's asked when a process first needs yt-dlp and then this often. In between, uv runs the copy it has, offline.
SPEC = ["--python", "3.12", "--from", "yt-dlp[default]@latest", "yt-dlp"]
REFRESH_S = 6 * 3600
REFRESH_RETRY_S = 600
_refreshed_at = 0.0


class Blocked(Exception):
    """YouTube is pushing back on this IP. Everything stops until the pause has passed."""


class NoMatch(Exception):
    """detail: what was searched and what came back. closest: the nearest miss, in words, if there was one."""

    def __init__(self, message, detail="", closest=None):
        super().__init__(message)
        self.detail = detail
        self.closest = closest


class NoUpload(NoMatch):
    """YouTube answered, and has nothing of this name and length."""


class SearchEmpty(YtdlpFailed):
    """Nothing came back at all, or nothing with a length. A search for anything returns something, so this is yt-dlp or YouTube
    changing, unless a search for a song found before still finds it."""


class Trace:
    """What one search asked and what came back, a line each. It goes in the log and behind the copy button."""

    def __init__(self, what):
        self.lines = [what]
        self.warnings = []

    def add(self, line):
        self.lines.append(line)

    def ran(self, r):
        for line in (r.stderr or "").splitlines():
            line = line[:200] + ("…" if len(line) > 200 else "")
            if line.startswith("WARNING:") and line not in self.warnings and len(self.warnings) < 3:
                self.warnings.append(line)

    def text(self, limit=1400):
        out = "\n".join(self.lines + [f"yt-dlp said: {w}" for w in self.warnings])
        return out if len(out) <= limit else out[:limit] + "…"


def _launcher():
    """uv, which runs yt-dlp at its newest version. None means a plain install, if there is one."""
    uv = os.environ.get("SWELL_UV")
    if uv:
        return [uv, "tool", "run"]
    return ["uvx"] if shutil.which("uvx") else None


def have_ytdlp():
    return _launcher() is not None or shutil.which("yt-dlp") is not None


def refresh(force=False):
    """Has uv check PyPI for a newer yt-dlp, at most every REFRESH_S. If PyPI can't be reached, the copy uv already has does until the next
    try: that isn't yt-dlp failing. Raises only if there's no copy at all."""
    global _refreshed_at
    base = _launcher()
    if not base or (not force and time.time() - _refreshed_at < REFRESH_S):
        return
    r = subprocess.run([*base, *SPEC, "--version"], capture_output=True, text=True, timeout=600)
    if r.returncode == 0:
        _refreshed_at = time.time()
        return
    held = subprocess.run([*base, "--offline", *SPEC, "--version"], capture_output=True, text=True, timeout=120)
    if held.returncode != 0:
        raise YtdlpFailed(f"couldn't get yt-dlp: {_error(r)}")
    _refreshed_at = time.time() - REFRESH_S + REFRESH_RETRY_S
    print(f"  couldn't check for a newer yt-dlp, so using {held.stdout.strip()}: {first_line(_error(r))}", flush=True)


def _ytdlp():
    base = _launcher()
    if not base:
        return ["yt-dlp"] if shutil.which("yt-dlp") else None
    refresh()
    return [*base, "--offline", *SPEC]


def _run(args, timeout=600):
    cmd = _ytdlp()
    if not cmd:
        raise YtdlpFailed("yt-dlp isn't installed, and neither is uv to run it")
    r = subprocess.run([*cmd, "--no-playlist", *os.environ.get("YTDLP_ARGS", "").split(), *args], capture_output=True, text=True, timeout=timeout)
    # A look at one video says it was turned away in a warning, and leaves with 0.
    if (r.returncode != 0 or NOTHING in r.stderr) and BLOCK.search(r.stderr):
        raise Blocked(r.stderr.strip()[-200:])
    return r


def _error(r):
    """yt-dlp's own ERROR: line, without the rest of its stderr."""
    for line in r.stderr.splitlines():
        if line.startswith("ERROR:"):
            return line[len("ERROR:"):].strip()
    return r.stderr.strip() or f"yt-dlp exited with {r.returncode}"


def check():
    """Fetches yt-dlp if it's run through uv, and proves it starts."""
    base = _launcher()
    if not base and not shutil.which("yt-dlp"):
        raise YtdlpFailed("yt-dlp isn't installed")
    r = subprocess.run([*base, *SPEC, "--version"] if base else ["yt-dlp", "--version"], capture_output=True, text=True, timeout=600)
    if r.returncode != 0:
        raise YtdlpFailed(_error(r))


def _json(*args, must=False, trace=None, label="yt-dlp", lengths=True):
    """must: a failure here means yt-dlp isn't working, which isn't the same as finding nothing. lengths: whether this listing has them to count."""
    r = _run(["-J", *args])
    if trace:
        trace.ran(r)
    if r.returncode != 0:
        if trace:
            trace.add(f"{label}: failed: {_error(r)}")
        if must:
            raise YtdlpFailed(_error(r), trace.text() if trace else "")
        return {}
    try:
        doc = json.loads(r.stdout)
    except json.JSONDecodeError:
        if trace:
            trace.add(f"{label}: output that isn't JSON")
        return {}
    if trace and "entries" in doc:
        entries = doc.get("entries") or []
        timed = f", {sum(e.get('duration') is not None for e in entries)} with a length" if lengths else ""
        trace.add(f"{label}: {len(entries)} results{timed}")
    return doc


def _watch(video):
    return f"https://www.youtube.com/watch?v={video}"


def _video(video, trace=None):
    """One upload's details, or {} if it's gone. Formats aren't needed to decide whether it's the song, so missing ones don't hide it: the
    download says so instead, in its own words. A removed one still gets a page, with a made-up title and no length."""
    e = _json("--skip-download", "--ignore-no-formats-error", _watch(video), trace=trace, label=video)
    if e and e.get("duration") is None:
        if trace:
            trace.add(f"  {label(e)}: no length")
        return {}
    return e


def label(e):
    """An upload in a few words, for the log."""
    ch = e.get("channel") or e.get("uploader")
    d = e.get("duration")
    return f'{e.get("id")} "{e.get("title")}"' + (f" by {ch}" if ch else "") + (f", {d:.0f} s" if d is not None else "")


def _search(q, trace=None, title=None):
    """Candidates, YouTube Music's songs first. Its listing has no lengths or channels, so each of those is looked at in full, which is a
    request each, and only if its name could be this song. A plain search last: that listing has lengths."""
    music = _json("--flat-playlist", "--playlist-end", "3", "--yes-playlist",
                  "https://music.youtube.com/search?q=" + urllib.parse.quote(q) + "#songs", trace=trace, label="YouTube Music songs", lengths=False).get("entries", [])
    for e in music:
        if title:
            why = _name_why_not(title, e)
            if why:
                if trace:
                    trace.add(f"  {label(e)}: {why}")
                continue
        full = _video(e["id"], trace)
        time.sleep(GAP_S)
        if full:
            yield full
    yield from _json("--flat-playlist", "--yes-playlist", f"ytsearch8:{q}", must=True, trace=trace, label="YouTube search").get("entries", [])


def _simple(s):
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def artist_ok(artist, e):
    names = [e.get("channel"), e.get("uploader"), e.get("title"), e.get("artist"), *(e.get("artists") or []), *(e.get("creators") or [])]
    where = _simple(" ".join(n for n in names if n))
    if not any(ord(c) > 127 for c in artist):
        return any(_simple(a) and _simple(a) in where for a in SPLIT.split(artist))
    joined = " ".join(n for n in names if n).lower()
    return any(a.strip().lower() in joined for a in SPLIT.split(artist))


def _name(s):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", s or "").lower())


def title_ok(title, e):
    """The upload names this song. Artist and length alone took Have You Ever Seen The Rain for Who'll Stop the Rain."""
    core = re.sub(r"\s*[(\[].*$", "", title).strip() or title
    wanted = {_name(core), _name(core.rsplit(" - ", 1)[-1])} - {""}
    if not wanted:
        return True
    names = [_name(e.get(k)) for k in ("track", "title")]
    return any(w in n or difflib.SequenceMatcher(None, w, n).ratio() > 0.85 for w in wanted for n in names if n)


def _name_why_not(title, e):
    """What a listing's name alone rules out: another song, or another version of it."""
    if not title_ok(title, e):
        return "another title"
    extra = {m.lower() for m in VERSION.findall(e.get("title") or "")} - {m.lower() for m in VERSION.findall(title)}
    return f"another version ({', '.join(sorted(extra))})" if extra else None


def why_not(artist, title, duration, e):
    """Why this upload isn't the song, or None if it is. Names first: "another title" says more about a different song than its length does."""
    d = e.get("duration")
    if d is None:
        return "no length"
    if not artist_ok(artist, e):
        return "artist not credited"
    why = _name_why_not(title, e)
    if why:
        return why
    if duration and abs(d - duration) > DURATION_TOLERANCE:
        return f"{d:.0f} s, not {duration:.0f}"
    if not duration and not SONG_LENGTH[0] <= d <= SONG_LENGTH[1]:
        return "not song-length"
    return None


def matches(artist, title, duration, e):
    return why_not(artist, title, duration, e) is None


def _official(artist, e):
    """2 for an art track, the release itself: on a "- Topic" channel, or on the artist's own once they've claimed it. 1 for anything else on
    the artist's own channel, 0 for someone else's."""
    ch = e.get("channel") or e.get("uploader") or ""
    if ch.endswith(" - Topic") or (e.get("description") or "").startswith("Provided to YouTube by"):
        return 2
    return int(_name(ch) in {_name(a) for a in [artist, *SPLIT.split(artist)]} - {""})


def _score(artist, title, duration, e):
    return _official(artist, e), _simple(title) in _simple(e.get("title")), -abs(e["duration"] - duration) if duration else 0


def _unbeatable(score, duration):
    """An art track of this title at this length: nothing further down a search would be preferred."""
    official, named, off = score
    return official == 2 and named and (not duration or off >= -SAME_CUT)


def find(artist, title, duration, named=None):
    """The best matching upload, or raises NoUpload, or SearchEmpty when nothing usable came back at all. named: one that's known to fit, to
    be beaten."""
    q = f"{artist} {title}"
    trace = Trace(f'Searched YouTube for "{q}", ' + (f"{duration:.0f} s" if duration else "length unknown"))
    best, closest, seen, untimed = None, None, set(), []
    timed = 0

    def consider(e):
        nonlocal best, closest, timed
        if not e:
            return
        if e.get("duration") is None:
            # Kept in case nothing with a length fits, which YouTube changing how it lists things can do: these then get a full look.
            if artist_ok(artist, e) and not _name_why_not(title, e) and e.get("id") and all(u["id"] != e["id"] for u in untimed):
                untimed.append(e)
            trace.add(f"  {label(e)}: no length")
            return
        if e.get("id") and e["id"] in seen:
            return
        seen.add(e.get("id"))
        timed += 1
        why = why_not(artist, title, duration, e)
        trace.add(f"  {label(e)}: {why or 'fits'}")
        if why:
            # The nearest miss: this song by this artist, at another length. Someone looking at a "Not on YouTube" wants to know.
            if closest is None and duration and matches(artist, title, 0, e):
                closest = f'"{e.get("title")}" by {e.get("channel") or e.get("uploader") or "?"}, {e["duration"]:.0f} s'
            return
        score = _score(artist, title, duration, e)
        if best is None or score > best[0]:
            best = (score, e)

    consider(named)
    for e in _search(q, trace, title):
        consider(e)
        if best and _unbeatable(best[0], duration):
            break
    if not best:
        for e in [u for u in untimed if u["id"] not in seen][:2]:
            consider(_video(e["id"], trace))
            time.sleep(GAP_S)
    if not best:
        if not timed:
            raise SearchEmpty("YouTube's search came back with nothing usable", trace.text())
        raise NoUpload("no matching audio", trace.text(), closest)
    return {**best[1], "closest": True}


def identity(entry):
    """What YouTube calls this song, for a sidecar. Only the ID that was downloaded: another search hit can be the wrong song, and an ID outranks names."""
    out = {"ids": [entry["id"]]}
    for k in ("track", "album", "channel", "artists", "closest"):
        if entry.get(k):
            out[k] = entry[k]
    return out


def find_known(video, artist, title, duration):
    """The upload a catalog, a search or the player named for this track, if it really fits: one request instead of a search. Otherwise a normal search,
    which it's still in if it's only a little off: a video with a longer end has the right name and the wrong length."""
    trace = Trace(f"Looked at {video}, the upload this song's listing named")
    e = _video(video, trace)
    why = why_not(artist, title, duration, e) if e else "gone"
    if not why and (not duration or abs(e["duration"] - duration) <= SAME_CUT):
        return e
    if e:
        trace.add(f"  {label(e)}: {why or 'fits, but there may be a closer one'}")
    try:
        return find(artist, title, duration, None if why else e)
    except (NoMatch, YtdlpFailed) as x:
        x.detail = f"{trace.text(400)}\n{x.detail}"
        raise


def upload(video):
    """The very upload a prepared song was made from, by its ID alone, which outranks any name. None if it's gone."""
    return _video(video) or None


def download(entry, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    vid = entry["id"]
    r = _run(["-f", "bestaudio", "-o", f"{out_dir}/{vid}.%(ext)s", "--no-part", "--no-mtime", _watch(vid)], timeout=1800)
    if r.returncode != 0:
        # A match was found. A 403 or a dropped connection says nothing about the song, and classify treats it as network trouble.
        raise NoMatch(f"download failed: {_error(r)}", f"Downloading {label(entry)}\n{r.stderr.strip()[-1200:]}")
    for f in os.listdir(out_dir):
        if f.startswith(vid + "."):
            return os.path.join(out_dir, f)
    raise NoMatch("download produced no file", f"Downloading {label(entry)}\n{r.stderr.strip()[-1200:]}")


def artist_uploads(artist, n=30):
    """Songs the stores don't list, from a yt-dlp search: credited to the artist, not another version, song-length. Each keeps its video,
    so preparing it later is one look rather than a search for what this already found."""
    out = []
    for e in _json("--flat-playlist", "--yes-playlist", f"ytsearch{n}:{artist} topic", must=True).get("entries", []):
        title = e.get("title") or ""
        d = e.get("duration")
        if not d or not 45 <= d <= 900 or not artist_ok(artist, e) or VERSION.search(title):
            continue
        for sep in (" - ", " – ", " — "):
            if sep in title and _simple(title.split(sep)[0]) in (_simple(artist), _simple(e.get("channel"))):
                title = title.split(sep, 1)[1]
                break
        title = re.sub(r"\s*[\[(](official|lyric|audio|video|visuali[sz]er|hd|4k)[^\])]*[\])]", "", title, flags=re.I).strip()
        if title:
            out.append({"artist": artist, "title": title, "duration": d, **({"video": e["id"]} if e.get("id") else {})})
    return out
