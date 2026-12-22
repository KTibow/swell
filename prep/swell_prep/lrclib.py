"""lrclib.net, through the extension's own code. helper/lyrics-tool.js owns the client, the shared lyrics store and the artist
walk, so there's one set of retry rules and one cache, and this works in a terminal with the extension off. It needs gjs,
which the worker already needs for sidecar keys."""
import json
import re
import shutil
import subprocess
import unicodedata

from .paths import extension_dir


class Outage(TimeoutError):
    """lrclib didn't answer. It says nothing about the song, and nothing gets remembered as a miss."""


def _start(*args):
    gjs = shutil.which("gjs")
    if not gjs:
        raise RuntimeError("needs gjs, which GNOME Shell installs")
    # stdin stays open while it runs: the tool exits when it closes, so killing us stops it too.
    return subprocess.Popen([gjs, "-m", f"{extension_dir()}/helper/lyrics-tool.js", "--", *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE)


def _tool(*args):
    p = _start(*args)
    out = p.stdout.read()
    p.stdin.close()
    code = p.wait()
    if code == 3:
        raise Outage("lrclib keeps failing")
    if code:
        raise RuntimeError(f"lyrics-tool {args[0]} exited with {code}")
    return json.loads(out)


def norm(s):
    s = unicodedata.normalize("NFKC", s or "").lower().replace("’", "'")
    s = re.sub(r"\s*&\s*", " and ", s)
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", s)).strip()


def find(artist, title, duration=0):
    """The record for this song or None, from the shared store if it's there. A remembered miss counts as None."""
    return _tool("find", artist, title, str(duration or 0))["record"]


def next_up(artists=(), limit=None, only_samples=False, everything=False):
    """What to prepare next: {next, count, due, settled}. See core/prepWork.js. artists stands in for the list in Settings."""
    args = [x for a in artists for x in ("--artist", a)]
    if limit is not None:
        args += ["--limit", str(limit)]
    return _tool("next", *args, *(["--only-samples"] if only_samples else []), *(["--all"] if everything else []))


def walk(names):
    """Yields what lyrics-tool walk prints, as it finds it: {type: catalog|songs, artist, songs: [[artist, title]]}, {type: artist, artist, done}, and last
    {type: end, pending, status}. Walks lrclib only where the shared store hasn't got the walk. If lrclib is down, it ends after a
    while with what it has, and pending names the artists it didn't finish."""
    p = _start("walk", *names)
    try:
        for line in p.stdout:
            yield json.loads(line)
        p.stdin.close()
        code = p.wait()
        if code:
            raise RuntimeError(f"lyrics-tool walk exited with {code}")
    finally:
        if p.poll() is None:
            p.kill()
