"""Why something failed, and whose fault it is. A problem with one song goes on the failed list and the worker moves on. A problem with
the network or this computer would fail every song the same way, so it stops the worker instead."""
import errno
import re

NETWORK = re.compile(r"certificate|ssl:|name resolution|name or service not known|network is unreachable|connection (refused|reset|aborted|timed out)"
                     r"|timed out|max retries exceeded|failed to establish|connecterror|temporary failure|no route to host|urlopen error"
                     r"|http error \d+|unable to download"
                     # uv, when it can't reach PyPI to check for a newer yt-dlp
                     r"|error sending request|failed to fetch|dns error|tcp connect|server error \(\d+", re.I)
DISK = re.compile(r"no space left|disk quota", re.I)


class SetupFailure(Exception):
    """The models or the runtime won't load: nothing to do with the song."""


class YtdlpFailed(Exception):
    """yt-dlp itself failed, rather than finding nothing. detail: what it was asked and what came back."""

    def __init__(self, message, detail=""):
        super().__init__(message)
        self.detail = detail


def first_line(text):
    lines = [l.strip() for l in str(text).splitlines() if l.strip()]
    return (lines[0] if lines else "unknown error")[:200]


def details(e, tb, limit=2000):
    """What's kept about a failure, for the log's reader and the copy button: what was asked and what came back first, since a traceback
    only says where it happened, and its message is already on the screen."""
    own = (getattr(e, "detail", "") or "").strip()[:limit * 3 // 4]
    if not own:
        return tb[-limit:]
    return f"{own}\n\n{tb[-(limit - len(own) - 2):]}"


def _text(e):
    out = []
    while e is not None and len(out) < 5:
        out.append(str(e))
        e = e.__cause__ or e.__context__
    return "\n".join(out)


def classify(e):
    """{scope: song|environment, kind, reason}. Network and disk come first: a download's error can hide inside a per-song exception."""
    text = _text(e)
    reason = first_line(e)
    if DISK.search(text) or getattr(e, "errno", None) == errno.ENOSPC:
        return {"scope": "environment", "kind": "disk", "reason": reason}
    if NETWORK.search(text) or isinstance(e, (ConnectionError, TimeoutError)):
        return {"scope": "environment", "kind": "network", "reason": reason}
    if isinstance(e, YtdlpFailed):
        return {"scope": "environment", "kind": "ytdlp", "reason": reason}
    if isinstance(e, (SetupFailure, ImportError, MemoryError, FileNotFoundError, PermissionError)):
        return {"scope": "environment", "kind": "setup", "reason": reason}
    return {"scope": "song", "kind": "song", "reason": reason}
