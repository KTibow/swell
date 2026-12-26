#!/bin/bash
# The song index in the real preferences window: dev/rig.sh -- dev/scn-songs.sh OUT_DIR [real|long|empty|timing|find] [dark]
# SWELL_LRCLIB_URL=http://127.0.0.1:9 keeps the made-up artists from being looked for on lrclib.
. "$REPO/dev/scene.sh"
OUT=$1; mkdir -p "$OUT"; MODE=${2:-real}; SCHEME=${3:-}
rm -rf "$XDG_DATA_HOME/swell" "$XDG_CACHE_HOME/swell"
names=$(python3 "$REPO/dev/song-index-fixture.py" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$MODE")
# Findable under their names, as the worker leaves them. Without that they're all still to prepare.
for f in "$XDG_DATA_HOME"/swell/tracks/*.json; do [ -e "$f" ] && gjs -m "$REPO/src/helper/sidecar-key.js" link "$f"; done
schema=org.gnome.shell.extensions.swell
gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas" set $schema artists "$names"
[ "$SCHEME" = dark ] && gsettings set org.gnome.desktop.interface color-scheme prefer-dark
sleep 2; clean_desktop
# Started here rather than by the bus, which came up before the shell had a display.
[ "$SCHEME" = dark ] && export ADW_DEBUG_COLOR_SCHEME=prefer-dark
GDK_BACKEND=wayland GSK_RENDERER=cairo /usr/bin/gjs -m /usr/share/gnome-shell/org.gnome.Shell.Extensions --gapplication-service > "$OUT/prefs-$MODE$SCHEME.log" 2>&1 &
# Asked before it's on the bus, the bus starts a second one with no display.
for _ in $(seq 1 90); do
  gdbus call --session -d org.freedesktop.DBus -o /org/freedesktop/DBus -m org.freedesktop.DBus.NameHasOwner org.gnome.Shell.Extensions | grep -q true && break
  sleep 1
done
gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.OpenExtensionPrefs "$UUID" "" "{}" >/dev/null
win=
for _ in $(seq 1 150); do
  win=$(ev 'global.get_window_actors().map(a=>{const r=a.meta_window.get_frame_rect(); return [r.x,r.y,r.width,r.height].join(" ")}).join(",")' | sed 's/^(true, //; s/[^0-9 ,]//g')
  win=${win%%,*}
  case "$win" in ""|" "|"0 0 0 0") ;; *) break;; esac
  sleep 1
done
echo "window at $win"; pgrep -a gjs | cut -c1-90; sleep 3
set -- $win; WX=$1; WY=$2; WW=$3; WH=$4
click() { ev "swellDev.move($1,$2)" >/dev/null; sleep 0.3; ev "swellDev.click()" >/dev/null; sleep ${3:-1.2}; }
"$REPO/dev/shot.sh" "$OUT/settings-$MODE$SCHEME.png"
# The Songs row is the first thing on the page.
click $((WX + WW / 2)) $((WY + 96)) 5
"$REPO/dev/shot.sh" "$OUT/index-$MODE$SCHEME.png"
if [ "$MODE" = file ]; then
  # Long enough for the album lookups, then a look further down and at the second artist.
  sleep 2
  "$REPO/dev/shot.sh" "$OUT/albums-looking.png"
  sleep 35
  "$REPO/dev/shot.sh" "$OUT/albums-1.png"
  ev "swellDev.move($((WX + 620)),$((WY + 400)))" >/dev/null; sleep 1
  for n in 2 3; do
    ev "for (let i = 0; i < 6; i++) swellDev.scrollDown()" >/dev/null; sleep 2
    "$REPO/dev/shot.sh" "$OUT/albums-$n.png"
  done
  click $((WX + 110)) $((WY + 154)) 25
  "$REPO/dev/shot.sh" "$OUT/albums-disphing.png"
fi
if [ "$MODE" = real ]; then
  # Page Down in the song list, with the pointer over it, then the other tabs.
  ev "swellDev.move($((WX + 620)),$((WY + 400)))" >/dev/null; sleep 1
  "$REPO/dev/shot.sh" "$OUT/index-focus-$SCHEME.png"
  for n in 1 2; do
    ev "for (let i = 0; i < 3; i++) swellDev.scrollDown()" >/dev/null; sleep 2
    "$REPO/dev/shot.sh" "$OUT/index-scroll$n-$SCHEME.png"
  done
  click $((WX + 110)) $((WY + 268)) 2
  "$REPO/dev/shot.sh" "$OUT/index-tanger-$SCHEME.png"
  click $((WX + 110)) $((WY + 154)) 2
  "$REPO/dev/shot.sh" "$OUT/index-mira-$SCHEME.png"
  click $((WX + 110)) $((WY + 192)) 2
  "$REPO/dev/shot.sh" "$OUT/index-nobody-$SCHEME.png"
fi
if [ "$MODE" = long ]; then
  ev "swellDev.move($((WX + 110)),$((WY + 400)))" >/dev/null; sleep 0.5
  for n in 1 2 3 4; do ev "for (let i = 0; i < 6; i++) swellDev.scrollDown()" >/dev/null; sleep 0.5; done
  sleep 1; click $((WX + 110)) $((WY + 340)) 3
  "$REPO/dev/shot.sh" "$OUT/index-long2.png"
fi
if [ "$MODE" = find ]; then
  type_in() { for ((i = 0; i < ${#1}; i++)); do ev "swellDev.key($(printf '%d' "'${1:i:1}"))" >/dev/null; sleep 0.12; done; }
  # A list that's been scrolled, a letter, the box emptied again, then a song by someone else, and nothing.
  sleep 4; ev "swellDev.move($((WX + 620)),$((WY + 400)))" >/dev/null; sleep 0.5
  ev "for (let i = 0; i < 12; i++) swellDev.scrollDown()" >/dev/null; sleep 2
  "$REPO/dev/shot.sh" "$OUT/find-0-scrolled$SCHEME.png"
  click $((WX + 110)) $((WY + 70)) 0.5
  type_in v; sleep 1.5; "$REPO/dev/shot.sh" "$OUT/find-1-letter$SCHEME.png"
  ev "swellDev.key(0xff08)" >/dev/null; sleep 2; "$REPO/dev/shot.sh" "$OUT/find-2-cleared$SCHEME.png"
  type_in "kerosenelan"; sleep 7; "$REPO/dev/shot.sh" "$OUT/find-3-song$SCHEME.png"
  type_in "zz"; sleep 1.5; "$REPO/dev/shot.sh" "$OUT/find-4-nothing$SCHEME.png"
fi
journalctl --user -n0 >/dev/null 2>&1
tail -5 "$RIG/logs/shell.log" 2>/dev/null | cut -c1-200
