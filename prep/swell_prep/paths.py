"""Where things live, following the extension's layout."""
import os
from . import NAME

UUID = f"{NAME}@kendell.dev"


# Where each stage goes, in stages/. The same names as STAGE_FOLDERS in the extension's core/io.js, which says when to change one.
STAGES = {"words": "words-4", "analysis": "analysis-3", "beats": "beats", "samples": "samples"}


def data_dir(*parts):
    return os.path.join(os.environ.get("XDG_DATA_HOME", os.path.expanduser("~/.local/share")), NAME, *parts)


def cache_dir(*parts):
    return os.path.join(os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), NAME, *parts)


def extension_dir():
    """Key and lyrics code are the extension's own, so the two can't disagree."""
    for d in (os.environ.get("SWELL_EXT_DIR"),
              os.path.join(os.environ.get("XDG_DATA_HOME", os.path.expanduser("~/.local/share")), "gnome-shell/extensions", UUID),
              os.path.normpath(os.path.join(os.path.dirname(__file__), "..", "..", "src"))):
        if d and os.path.exists(os.path.join(d, "helper", "sidecar-key.js")):
            return d
    raise RuntimeError("Can't find the extension: install it first, or set SWELL_EXT_DIR")
