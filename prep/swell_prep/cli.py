"""swell-prep: prepares songs so the extension can play them offline, with word timing and a background planned from the song."""
import argparse
import contextlib
import json
import os
import shutil
import sys
import time
import traceback

from . import failures, state
from .paths import cache_dir, data_dir

BLOCK_PAUSE = 1800
# About 75 minutes of an outage in all, before a song is prepared without waiting for its lyrics.
LYRIC_TRIES = 5
LYRIC_RETRY_BASE = 300
MAX_SLEEP = 300
# A look means a gjs start, so not every second.
SEARCH_POLL = 15
NETWORK_PAUSE = 300
NETWORK_PAUSE_MAX = 3600
SAME_ERROR_STOP = 3
# YouTube having nothing is an answer, and it's looked for again later: uploads turn up. Sooner for a song someone played, which exists.
NO_AUDIO_RECHECK = 30 * 86400
NO_AUDIO_RECHECK_PLAYED = 7 * 86400
# After this many in a row, check that the search still finds a song it found before. Each check that passes doubles the wait for the next.
NO_AUDIO_CHECK = 3
NETWORK_TRIES = 6
CRASH_TRIES = 3
# An artist's yt-dlp search is good for this long, as catalogs and walks are: editing the list searches again only for what's come due.
UPLOADS_FRESH_S = 7 * 86400


def _lyrics_for(it, lrclib):
    """The song's lyrics, {} if lrclib truly has none, None if it's waiting: an outage isn't "no lyrics", so the song
    stays on the list and tries again later. After a few tries it goes ahead without."""
    if it.get("record"):
        return it["record"]
    try:
        return lrclib.find(it["artist"], it["title"], it.get("duration") or 0) or {}
    except lrclib.Outage as e:
        tries = it.get("lyric_tries", 0) + 1
        if tries >= LYRIC_TRIES:
            print(f"  lrclib still down after {tries} tries, going ahead without its lyrics: {e}", flush=True)
            return {}
        wait = LYRIC_RETRY_BASE * 2 ** (tries - 1)
        print(f"  lrclib is busy, trying this song's lyrics again in {wait / 60:.0f} min", flush=True)
        state.defer(it, lyric_tries=tries, not_before=time.time() + wait)
        return None


def _known_uploads(n=2):
    """Prepared songs and the length their upload had, newest first: what a working search has to find again."""
    out = []
    try:
        names = [os.path.join(data_dir("tracks"), f) for f in os.listdir(data_dir("tracks")) if f.endswith(".json")]
    except OSError:
        return out
    for path in sorted(names, key=lambda f: os.path.getmtime(f), reverse=True):
        try:
            with open(path) as f:
                m = json.load(f)["match"]
        except (OSError, ValueError, KeyError):
            continue
        if (m.get("youtube") or {}).get("ids"):
            out.append((m["artist"], m["title"], m.get("audio_s") or m.get("duration_s") or 0))
            if len(out) == n:
                break
    return out


def _search_works(fetch):
    """None if nothing is known to check against, or the check couldn't run. False only if every song it was asked about is gone: one
    upload can be taken down. A newer yt-dlp is the usual fix for a search YouTube broke, so that comes first."""
    known = _known_uploads()
    if not known:
        return None
    try:
        fetch.refresh(force=True)
    except Exception as e:
        print(f"  couldn't check for a newer yt-dlp: {failures.first_line(e)}", flush=True)
    for artist, title, length in known:
        try:
            fetch.find(artist, title, length)
            return True
        except fetch.NoUpload:
            continue
        except Exception as e:
            print(f"  couldn't check the search: {failures.first_line(e)}", flush=True)
            return None
    return False


def _worker(a):
    from . import lrclib
    from .prep import Prep, fetch
    # Low priority all the way: nice, and idle I/O where the kernel offers it.
    try:
        os.nice(19)
        os.system(f"ionice -c3 -p {os.getpid()} >/dev/null 2>&1")
    except OSError:
        pass
    os.environ.setdefault("OMP_NUM_THREADS", str(a.threads))
    with open(state.state_path("worker.lock"), "a+") as lock:
        import fcntl
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("another worker is running")
            return 0
        # We hold the lock, so anything in the work directory was left by a worker that got killed.
        shutil.rmtree(cache_dir("work"), ignore_errors=True)
        p = Prep(a.separator, a.threads, a.keep_stems, log=lambda m: print(m, flush=True))
        done = failed = queued = 0
        pause = BLOCK_PAUSE
        waiting = False
        net_pause = NETWORK_PAUSE
        repeats, last_reason = 0, None
        just_done = None
        missing, next_check = [], NO_AUDIO_CHECK
        nowhere = 0

        def say(**kw):
            state.status(**kw, done=done, failed=failed, queued=queued, no_audio=nowhere)

        while True:
            if state.disk_use() > a.max_disk_gb * state.GB:
                say(state="stopped", cap=a.max_disk_gb, message=f"size cap reached ({a.max_disk_gb} GB)")
                return 0
            try:
                up = lrclib.next_up(a.artist, a.limit, a.only_samples)
            except Exception as e:
                # Nothing can be worked out without this, and that's the computer's problem rather than a song's.
                say(state="blocked", kind="setup", message=failures.first_line(e), detail=traceback.format_exc()[-2000:])
                print(f"stopping: {failures.first_line(e)}", flush=True)
                return 3
            queued = up["count"]
            if up["settled"]:
                state.forget_requests(up["settled"])
            it = up["next"]
            if it is None:
                if a.only_samples:
                    break
                if up["due"] is None:
                    # A search is still finding songs: this isn't done, so wait for it without saying so.
                    if not state.search_running():
                        break
                    if not waiting:
                        say(state="looking")
                        waiting = True
                    time.sleep(SEARCH_POLL)
                    continue
                # Only songs waiting on lrclib are left. Say so, with the wait: this isn't idle.
                due = up["due"]
                say(state="waiting", until=int(due))
                print(f"lrclib is busy, trying again in {max(0, due - time.time()) / 60:.0f} min", flush=True)
                time.sleep(min(max(due - time.time(), 0.01), MAX_SLEEP))
                continue
            waiting = False
            # A success that doesn't show on disk would come round again for ever, hours of CPU each time.
            if state.song_key(it) == just_done:
                print(f"  prepared, but it still reads as not prepared: setting it aside: {it['artist']} - {it['title']}", flush=True)
                state.fail(it, "prepared, but it can't be found under this name and length")
                just_done = None
                continue
            label = f"{it['artist']} - {it['title']}"
            song = {k: it[k] for k in ("artist", "title", "duration", "group", "job", "path", "request") if k in it}
            def stage(name):
                print(f"  {name}", flush=True)
                say(state="working", current=label, song=song, stage=name)
            p.stage = stage
            say(state="working", current=label, song=song)
            print(label, flush=True)
            try:
                t = time.time()
                if it.get("job") == "samples":
                    r = p.samples_for(it["path"])
                    print(f"  samples in {time.time() - t:.0f} s: {r['hits']} matches", flush=True)
                    done += 1
                    state.finish(it)
                    time.sleep(a.pause)
                    continue
                p.stage("finding lyrics")
                # Beats and the like don't come from the lyrics, so they don't wait for lrclib.
                record = {} if it.get("redo") and "words" not in it["redo"] else _lyrics_for(it, lrclib)
                if record is None:
                    continue
                extra = {"video": it["video"]} if it.get("video") else {}
                if it.get("replaces"):
                    # Made again, from the upload it was made from: replaces says the video is that one.
                    extra.update(force=True, replaces=it["replaces"])
                if it.get("redo"):
                    extra["only"] = it["redo"]
                r = p.song(it["artist"], it["title"], it.get("duration") or 0, record=record, **extra)
                print(f"  ok in {time.time() - t:.0f} s: {r.get('path')}", flush=True)
                # Another length comes out under another name, and the song still has only the one file.
                if it.get("replaces") and r.get("path") != it["replaces"]:
                    with contextlib.suppress(OSError):
                        os.unlink(it["replaces"])
                done += 1
                pause = BLOCK_PAUSE
                net_pause = NETWORK_PAUSE
                repeats, last_reason = 0, None
                missing, next_check = [], NO_AUDIO_CHECK
                just_done = state.song_key(it)
                state.finish(it)
            except fetch.Blocked as e:
                # Stop asking: it stays on the list, a long wait, doubling while blocks keep coming.
                say(state="paused", kind="youtube", until=int(time.time() + pause), message=f"YouTube asked us to stop: waiting {pause // 60} min")
                print(f"  BLOCKED: {e}; pausing {pause // 60} min", flush=True)
                time.sleep(pause)
                pause = min(pause * 2, 8 * BLOCK_PAUSE)
            except Exception as e:
                # lrclib's number was wrong, which is nothing to do with the song. It doesn't count towards SAME_ERROR_STOP either.
                if isinstance(e, fetch.NoUpload) and it.get("unconfirmed"):
                    print("  no upload of this length: setting it aside", flush=True)
                    state.set_aside(it)
                    time.sleep(a.pause)
                    continue
                # Nothing usable came back at all. That's a broken search unless one for a song found before still finds it, and then it's
                # this song's search that came back odd, which is the same answer as nothing on YouTube.
                odd = False
                if isinstance(e, fetch.SearchEmpty) and not it.get("job"):
                    odd = _search_works(fetch) is True
                    verdict = "the search still finds songs it found before, so this is about this song" if odd else "the search can't be shown to work"
                    print(f"  nothing usable came back, and {verdict}", flush=True)
                # Nothing on YouTube by this name and length. Not a failure, and not counted towards SAME_ERROR_STOP: a run of these is
                # an artist with little on YouTube. What a run could also be is a search that's quietly broken, so that's checked instead.
                if (isinstance(e, fetch.NoUpload) or odd) and not it.get("job"):
                    wait = NO_AUDIO_RECHECK_PLAYED if it.get("request") else NO_AUDIO_RECHECK
                    print(f"  nothing on YouTube: looking again in {wait // 86400} days", flush=True)
                    if getattr(e, "detail", ""):
                        print("    " + e.detail.replace("\n", "\n    "), flush=True)
                    state.no_audio(it, wait, closest=getattr(e, "closest", None))
                    nowhere += 1
                    missing.append(it)
                    if len(missing) >= next_check:
                        next_check *= 2
                        works = _search_works(fetch)
                        print(f"  {len(missing)} in a row with nothing on YouTube; the search {'still works' if works else 'is broken' if works is False else 'went unchecked'}", flush=True)
                        if works is False:
                            # Those answers came from a broken search, so they don't count.
                            state.forget(missing)
                            message = "YouTube's search no longer finds songs it found before"
                            say(state="blocked", kind="ytdlp", message=message, detail=failures.details(e, traceback.format_exc()))
                            print(f"stopping: {message}", flush=True)
                            return 3
                    time.sleep(a.pause)
                    continue
                why = failures.classify(e)
                detail = failures.details(e, traceback.format_exc())
                if why["scope"] == "environment":
                    print(detail, flush=True)
                    # This would fail every song the same way. The song stays where it is, and nothing counts as failed.
                    if why["kind"] != "network":
                        say(state="blocked", kind=why["kind"], message=why["reason"], detail=detail)
                        print(f"stopping: {why['reason']}", flush=True)
                        return 3
                    tries = it.get("network_tries", 0) + 1
                    if tries < NETWORK_TRIES:
                        # To the back: if it's only this song's download, the others still get their turn.
                        state.defer(it, network_tries=tries)
                        say(state="paused", kind="network", until=int(time.time() + net_pause), message=why["reason"])
                        print(f"network trouble, trying again in {net_pause // 60} min: {why['reason']}", flush=True)
                        time.sleep(net_pause)
                        net_pause = min(net_pause * 2, NETWORK_PAUSE_MAX)
                        continue
                    # Hours of this for one song while others worked, or it would hold everything up for good.
                    why = {**why, "reason": f"kept failing: {why['reason']}"}
                    print(f"  giving up on this one for now: {why['reason']}", flush=True)
                    failed += 1
                    state.fail(it, why["reason"], detail)
                    continue
                print(f"  failed: {why['reason']}", flush=True)
                if getattr(e, "detail", ""):
                    print("    " + e.detail.replace("\n", "\n    "), flush=True)
                failed += 1
                state.fail(it, why["reason"], detail)
                # The same words song after song isn't about the songs.
                repeats = repeats + 1 if why["reason"] == last_reason else 1
                last_reason = why["reason"]
                if repeats >= SAME_ERROR_STOP:
                    say(state="blocked", kind="repeated", count=repeats, message=why["reason"], detail=detail)
                    print(f"stopping: {repeats} songs in a row failed with: {why['reason']}", flush=True)
                    return 3
            time.sleep(a.pause)
        queued = 0
        say(state="idle")
    return 0


def _artists(a):
    with state.searching():
        return _search(a)


def _search(a):
    """Fills the files the derived list reads: the catalogs, the walks, and yt-dlp's finds. A worker running alongside prepares what turns up
    straight away, and the extension starts one on the first "found" line."""
    from .fetch import Blocked, artist_uploads, have_ytdlp
    from .lrclib import norm, walk
    names = [n.strip() for n in a.names]
    results = state.load_results()
    found = {n: {tuple(x) for x in results.get(n, {}).get("songs", [])} if not a.yt else set() for n in names}
    finished, failed = set(), 0
    catalogued = set()

    def note(artist, songs):
        found[artist].update(tuple(s) for s in songs)
        if songs:
            print(f"found {len(found[artist])} songs", flush=True)

    def save(artist, pending=False):
        results[artist] = {"found": len(found[artist]), "songs": sorted(found[artist]), "at": int(time.time())}
        if pending:
            results[artist]["pending"] = True
        state.save_results(results)

    def finish(artist, done):
        """After lrclib's part for this artist: yt-dlp for what's missing. It runs whether or not lrclib answered."""
        nonlocal failed
        finished.add(artist)
        print(f"{artist}: {len(found[artist])} songs found", flush=True)
        # The stores' own track lists beat a sample of YouTube results, so this is only for an artist they don't know.
        if a.yt and have_ytdlp() and artist not in catalogued and len(found[artist]) < a.limit:
            known = {norm(t) for _, t in found[artist]}
            held, at = state.held_uploads(artist)
            if held is not None and time.time() - at < UPLOADS_FRESH_S:
                extra = [e for e in held if norm(e["title"]) not in known]
                print(f"{artist}: {len(extra)} more from the yt-dlp search {(time.time() - at) / 86400:.0f} days ago", flush=True)
                note(artist, [(e["artist"], e["title"]) for e in extra])
                save(artist, pending=not done)
                return
            state.search_status(state="searching", artist=artist, artist_index=names.index(artist) + 1, artists=len(names), found=sum(map(len, found.values())))
            try:
                extra = [e for e in artist_uploads(artist) if norm(e["title"]) not in known]
                print(f"{artist}: {len(extra)} more from a yt-dlp search; any lrclib has no lyrics for get visuals only", flush=True)
                state.save_uploads(artist, extra)
                note(artist, [(e["artist"], e["title"]) for e in extra])
            except Blocked as e:
                print(f"{artist}: yt-dlp search blocked, skipping it for now: {e}", flush=True)
            except Exception as e:
                # A broken yt-dlp must not lose what lrclib already found.
                print(f"{artist}: yt-dlp search failed: {e}", flush=True)
                failed += 1
        save(artist, pending=not done)

    end = None
    try:
        for m in walk(names):
            if m["type"] == "songs":
                note(m["artist"], m["songs"])
                save(m["artist"], pending=True)
            elif m["type"] == "catalog":
                catalogued.add(m["artist"])
                note(m["artist"], m["songs"])
                save(m["artist"], pending=True)
                print(f"{m['artist']}: {len(m['songs'])} songs in their discography; any lrclib has no lyrics for get visuals only", flush=True)
            elif m["type"] == "artist":
                finish(m["artist"], m["done"])
            elif m["type"] == "end":
                end = m
    except Exception as e:
        print(f"search failed: {e}", flush=True)
        failed += 1
    # Nothing gets recorded as "no songs" for an artist the search never reached: that isn't what happened.
    for artist in names:
        if artist not in finished:
            finish(artist, False)
    for artist in (end or {}).get("pending", []):
        print(f"{artist}: lrclib is busy, so this search isn't finished. It carries on later", flush=True)
    # Back to what the walk ended on. Search state is its own, so the worker's "idle" can't read as a finished search.
    if end and end.get("status"):
        state.search_status(**end["status"])
    else:
        state.search_status(state="done", artists=len(names), found=sum(map(len, found.values())))
    return 1 if failed else 0


def _setup_models(a):
    """Downloads every model and loads it, so the first song has nothing left to fetch. Runs word timing on a second of silence, which
    is the only way to know the runtime really works on this computer."""
    from .prep import Prep
    p = Prep(a.separator, a.threads, False, log=lambda m: print(m, flush=True))
    p.load_all()
    print("models ready", flush=True)
    return 0


def _check_ytdlp(a):
    from .fetch import check
    check()
    return 0


def _crashed(a):
    """The extension saw the worker die mid-song, killed or crashed, with no chance to say why. A song that keeps doing this, most likely by
    running out of memory, is set aside so the rest get their turn."""
    try:
        it = json.load(open(state.state_path("prep-status.json"))).get("song")
    except (OSError, ValueError):
        return 0
    if not it:
        return 0
    held = next((i for i in state._load_entries() if state.song_key(i) == state.song_key(it)), {})
    n = held.get("crashes", 0) + 1
    if n >= CRASH_TRIES:
        print(f"{it['artist']} - {it['title']}: set aside after stopping the worker {n} times", flush=True)
        state.fail(it, "the worker stopped during this song, possibly out of memory")
    else:
        state.touch(it, crashes=n)
    return 0


def _samples(a):
    print("asked for" if state.add_samples(a.path) else "already asked for", flush=True)
    return 0


def _retry_failed(a):
    print(f"{state.retry_failed()} songs to try again", flush=True)
    return 0


def _add(a):
    state.add(a.artist, a.title, a.duration, a.video)
    return 0


def _file(a):
    from .prep import Prep
    p = Prep(a.separator, a.threads, a.keep_stems, log=lambda m: print(m, flush=True))
    rec = None
    if a.lrc:
        rec = {"syncedLyrics": open(a.lrc).read()}
    elif a.record:
        rec = json.load(open(a.record))
    r = p.song(a.artist, a.title, a.duration, audio=a.audio, record=rec, force=a.force)
    r.pop("lines", None)
    print(json.dumps(r, ensure_ascii=False))
    return 0


def _status(a):
    try:
        print(open(state.state_path("prep-status.json")).read())
    except OSError:
        print("{}")
    from . import lrclib
    print(f"to prepare {lrclib.next_up()['count']}, disk {state.disk_use() / 1e6:.1f} MB in {data_dir()}")
    for stage, size in state.usage().items():
        print(f"  {stage}: {size / 1e6:.1f} MB")
    return 0


def _next(a):
    from . import lrclib
    print(json.dumps(lrclib.next_up(a.artist, a.limit, everything=a.all), ensure_ascii=False))
    return 0


def main():
    ap = argparse.ArgumentParser(prog="swell-prep", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(s):
        s.add_argument("--separator", default="fast", choices=["fast", "quality"], help="fast: HTD_11k. quality: Voc_FT, slower with cleaner vocals")
        s.add_argument("--threads", type=int, default=max(2, min(8, len(os.sched_getaffinity(0)) // 2)), help="default: half the cores, 2 to 8. It runs at idle priority, so other work comes first")
        s.add_argument("--keep-stems", action="store_true", help="keep the vocal stem. Audio is otherwise deleted when the song is done")

    s = sub.add_parser("artists", help="find these artists' songs: the stores' catalogs, lrclib, and a yt-dlp search if the stores don't know them")
    s.add_argument("names", nargs="+")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--no-yt", dest="yt", action="store_false", help="only what lrclib lists; no yt-dlp search")
    s.set_defaults(fn=_artists)
    s = sub.add_parser("add", help="ask for one song")
    s.add_argument("artist")
    s.add_argument("title")
    s.add_argument("--duration", type=float, default=0)
    s.add_argument("--video", help="the YouTube video it was played from, if it was: that upload is looked at first, instead of a search")
    s.set_defaults(fn=_add)
    s = sub.add_parser("worker", help="prepare what's next until nothing is, one song at a time at low priority")
    common(s)
    s.add_argument("--artist", action="append", default=[], help="an artist to prepare, instead of the list in Settings. Give it once for each")
    s.add_argument("--limit", type=int, default=50, help="songs per artist counting those beyond the discography, which is exempt")
    s.add_argument("--max-disk-gb", type=float, default=2.0)
    s.add_argument("--pause", type=float, default=2.0, help="seconds between songs")
    s.add_argument("--only-samples", action="store_true", help="only sample searches someone asked for, then stop")
    s.set_defaults(fn=_worker)
    s = sub.add_parser("file", help="prepare one audio file you already have")
    common(s)
    s.add_argument("audio")
    s.add_argument("--artist", required=True)
    s.add_argument("--title", required=True)
    s.add_argument("--duration", type=float, default=0)
    s.add_argument("--lrc", help="line-synced LRC, instead of asking lrclib")
    s.add_argument("--record", help="an lrclib record as JSON")
    s.add_argument("--force", action="store_true")
    s.set_defaults(fn=_file)
    s = sub.add_parser("setup-models", help="download and load every model the worker needs")
    common(s)
    s.set_defaults(fn=_setup_models)
    s = sub.add_parser("check-ytdlp", help="fetch yt-dlp if it's run through uv, and check it starts")
    s.set_defaults(fn=_check_ytdlp)
    s = sub.add_parser("samples", help="ask for a sample search for a prepared song, given its sidecar")
    s.add_argument("path")
    s.set_defaults(fn=_samples)
    s = sub.add_parser("crashed", help="note that the worker died during its current song")
    s.set_defaults(fn=_crashed)
    s = sub.add_parser("retry-failed", help="try the songs that couldn't be prepared again")
    s.set_defaults(fn=_retry_failed)
    s = sub.add_parser("next", help="what would be prepared next, as JSON")
    s.add_argument("--artist", action="append", default=[])
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--all", action="store_true", help="the whole list")
    s.set_defaults(fn=_next)
    s = sub.add_parser("status")
    s.set_defaults(fn=_status)
    a = ap.parse_args()
    sys.exit(a.fn(a))
