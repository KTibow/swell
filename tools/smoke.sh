#!/bin/bash
# tools/smoke.sh — run on your own machine after `make zip`. Prints PASS/FAIL per check.
#
# Starts a throwaway headless GNOME Shell (own D-Bus session, own PipeWire, own HOME), installs the extension there,
# drives a scripted fake player through it, and tears everything down. Your session, settings and audio are untouched.
# Needs: gnome-shell, gjs, pipewire, wireplumber, pipewire-pulse, ffmpeg, python3.
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd); export REPO
[ -d "$REPO/build/stage" ] || { echo "run 'make zip' first"; exit 2; }
export SWELL_RIG=${SWELL_RIG:-$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/swell-smoke.XXXXXX")}
ASSETS=$SWELL_RIG/assets; mkdir -p "$ASSETS"
[ -e "$ASSETS/song.wav" ] || python3 "$REPO/dev/make-song.py" "$ASSETS/song.wav" 45
export SWELL_ASSETS=$ASSETS
timeout --foreground 280 "$REPO/dev/rig.sh" -- bash -c '"$REPO/dev/scn-smoke.sh" > "$HOME/smoke.txt" 2>&1'
cat "$SWELL_RIG/home/smoke.txt"
# The tick after shutdown can touch disposed actors while the session is dying; only errors before that count.
ERRS=$(sed '/Shutting down GNOME Shell/,$d' "$SWELL_RIG/logs/shell.log" | grep -A3 'JS ERROR' | grep -c "$(sed -n 's/.*"uuid": "\(.*\)".*/\1/p' "$REPO/src/metadata.json")")
[ "$ERRS" = 0 ] && echo "PASS  no JavaScript errors from the extension" || { echo "FAIL  $ERRS JavaScript errors, see $SWELL_RIG/logs/shell.log"; }
grep -q '^FAIL' "$SWELL_RIG/home/smoke.txt" && RC=1 || RC=0
[ "$ERRS" = 0 ] || RC=1
[ $RC = 0 ] && { rm -rf "$SWELL_RIG"; echo "ALL PASSED"; } || echo "logs kept in $SWELL_RIG"
exit $RC
