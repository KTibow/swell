#!/bin/bash
# Pass/fail walkthrough inside the rig. tools/smoke.sh runs this.
. "$REPO/dev/scene.sh"
UUID=$(python3 -c "import json; print(json.load(open('$REPO/src/metadata.json'))['uuid'])")
# Ask the rig's own PipeWire and this session's helper path: the real session may be running the same programs.
capture_on() { pw-dump 2>/dev/null | grep -q '"node.name": ".*-analyzer"'; }
helper_on() { pgrep -f "$XDG_DATA_HOME/gnome-shell/extensions/.*/helper/analyzer.js" >/dev/null; }
# The background's numbers now, and whether they're the same half a second later.
field() { ev 'JSON.stringify(Object.values(swellDev.state().field).flat().map(x => +x.toFixed(2)))'; }
stands() { local a; a=$(field); sleep 0.5; [ "$a" = "$(field)" ] && echo still || echo moving; }
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1${2:+  ($2)}"; }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "got '$2', want '$3'"; fi; }
val() { ev "(() => { const s = swellDev.state(); return String($1); })()" | sed -E "s/^\(true, '\"?//; s/\"?'\)$//"; }
ver=$(gdbus call --session -d org.gnome.Shell -o /org/gnome/Shell -m org.freedesktop.DBus.Properties.Get org.gnome.Shell ShellVersion | sed -E "s/.*'(.*)'.*/\1/")
echo "GNOME Shell $ver"
st=$(gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.GetExtensionInfo "$UUID" | grep -oE "'state': <[0-9.]+>" | grep -oE '[0-9.]+')
check "extension is ACTIVE" "$st" "1.0"
check "no player: pill hidden" "$(val s.shown)" "false"
start_fake fake truncating
sleep 3
clean_desktop
check "player found: pill shown" "$(val s.shown)" "true"
sleep 2
check "lyrics loaded" "$(val s.kind)" "synced"
check "truncating player detected" "$(val s.clockMode)" "truncating"
# Art whose file turns up after the track does.
late=$(mktemp -u --suffix=.png)
ev "const c=swellDev.ctl(); c._loadArt(c.trackKey, 'file://$late'); true" >/dev/null
sleep 0.4
check "art that isn't there yet shows none" "$(ev 'swellDev.ctl().ui.art.visible')" "(true, 'false')"
python3 -c "import sys,zlib,struct;c=lambda t,d:struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d));open(sys.argv[1],'wb').write(b'\x89PNG\r\n\x1a\n'+c(b'IHDR',struct.pack('>IIBBBBB',64,64,8,2,0,0,0))+c(b'IDAT',zlib.compress((b'\0'+b'\xc0\x30\x20'*64)*64))+c(b'IEND',b''))" "$late"
sleep 2.6
check "and appears once it is" "$(ev 'swellDev.ctl().ui.art.visible')" "(true, 'true')"
rm -f "$late"
# Card states: a lookup against a busy lrclib, then no lyrics at all. Scripted client, no network.
ev 'const c=swellDev.ctl(); c.lyrics.client={get:async()=>({kind:"fail",retryAfterMs:0}),search:async()=>({kind:"fail",retryAfterMs:0})}; c.ui.setLyricsStatus("looking"); c.lyrics.cancel(); globalThis.__t={title:"Busy Song "+Date.now(),artist:"Nobody",album:"",lengthSec:100,url:"",artUrl:""}; c.lyrics.fetch(__t,()=>{},null,()=>c.ui.setLyricsStatus("busy")); true' >/dev/null
sleep 1
check "busy lrclib says so" "$(ev 'swellDev.ctl().ui.lyricsView.placeholder.text')" "(true, '\"lrclib is busy, still trying\"')"
check "pill still shows the title with no lyrics" "$(val 's.shown')" "true"
h=$(val 'swellDev.ctl().ui.cardRect.h'); [ "$h" -lt 220 ] && pass "status card is short ($h px)" || fail "status card is short" "$h px"
ev 'const c=swellDev.ctl(); c.lyrics.cancel(); c.ui.setLyrics({kind:"none",lines:[]}); true' >/dev/null
sleep 0.3
check "no lyrics says so" "$(ev 'swellDev.ctl().ui.lyricsView.placeholder.text')" "(true, '\"No lyrics found for this song\"')"
h=$(val 'swellDev.ctl().ui.cardRect.h'); [ "$h" -lt 220 ] && pass "no-lyrics card is short ($h px)" || fail "no-lyrics card is short" "$h px"
ev 'const c=swellDev.ctl(); c.ui.setLyrics(c.model); true' >/dev/null
h=$(val 'swellDev.ctl().ui.cardRect.h'); [ "$h" -gt 400 ] && pass "lyrics fill the card ($h px)" || fail "lyrics fill the card" "$h px"
u=$(val 'Math.round(s.uncertaintyMs)'); [ "${u:-999}" -lt 40 ] && pass "position clock converged (+-$u ms)" || fail "position clock converged" "+-$u ms"
ev 'JSON.stringify(swellDev.ctl().ui.pillRect)' >/dev/null
sleep 8
check "a prepared song's background moves" "$(stands)" "moving"
capture_on && fail "and nothing is captured for it" || pass "and nothing is captured for it"
X=$(val 's.pill.x + 100'); Y=$(val 's.pill.y + 10')
ev "swellDev.move($X, $Y)" >/dev/null
sleep 1.6
check "hover opens the card" "$(val s.p)" "1"
sleep 0.2
# The next song's lyrics from the cache come while the card is still starting to shrink to its status.
ev 'const c=swellDev.ctl(); c.ui.setLyricsStatus("looking"); c.ui.setLyrics(c.model); true' >/dev/null
sleep 0.6
h=$(val 'swellDev.ctl().ui.cardRect.h'); [ "$h" -gt 400 ] && pass "cached lyrics right after a song change keep the card full" || fail "cached lyrics right after a song change keep the card full" "$h px"
ev 'swellDev.key(0xff1b)' >/dev/null
sleep 0.8
check "Esc closes it" "$(val s.p)" "0"
ev 'swellDev.move(10, 500)' >/dev/null
sleep 0.5
ev "swellDev.move($X, $Y)" >/dev/null
sleep 0.8
check "hover opens it again" "$(val s.p)" "1"
# Centered when the scroll range allows it, otherwise the list is at its top or bottom bound.
ok=$(ev '(()=>{const v=swellDev.ctl().ui.lyricsView; const i=v.active; if(i<0) return v.column.translation_y===0; const r=v.rows[i]; const [,ry]=r.get_transformed_position(); const [,vy]=v.get_transformed_position(); const off=Math.abs(ry+r.height/2-(vy+v.height/2)); const y=v.column.translation_y; return off<=3||y===0||y===v._scrollMin;})()')
check "active line centered, or the list at a bound" "$ok" "(true, 'true')"
check "list starts right under the header" "$(ev 'swellDev.ctl().ui.lyricsView._targetFor(0)')" "(true, '0')"
# The last line can be scrolled clear of the fade and the controls.
ev '(()=>{const v=swellDev.ctl().ui.lyricsView; v.column.remove_transition("translation-y"); v.scrollY=v._scrollMin; v.column.translation_y=v.scrollY; v.userScrollUntil=Date.now()+3000; return true})()' >/dev/null
sleep 0.2
clear=$(ev '(()=>{const v=swellDev.ctl().ui.lyricsView; const r=v.rows[v.rows.length-1]; const [,ry]=r.get_transformed_position(); const [,vy]=v.get_transformed_position(); return ry+r.height<=vy+v.height+1})()')
check "last line scrolls clear of the controls" "$clear" "(true, 'true')"
ev '(()=>{const v=swellDev.ctl().ui.lyricsView; v.userScrollUntil=0; v.snapTo(v.active); return true})()' >/dev/null
ev 'const r=swellDev.ctl().ui.lyricsView.rows[3]; const [x,y]=r.get_transformed_position(); swellDev.move(x+40,y+10); true' >/dev/null
sleep 0.5
ev 'swellDev.click(); true' >/dev/null
sleep 0.6
want=$(val 'swellDev.ctl().model.lines[3].t'); pos=$(val 'Math.round(s.pos*1000)')
[ "$pos" -ge "$want" ] && [ "$pos" -lt "$((want+1500))" ] && pass "clicking a line seeks there" || fail "clicking a line seeks there" "line at $want, position $pos"
# Before the first line every row is bright; once one is playing, only its neighbours are.
ev '(()=>{const v=swellDev.ctl().ui.lyricsView; v.snapTo(-1); return true})()' >/dev/null
sleep 0.8
check "only the lines beside the active one are bright" "$(ev '(()=>{const v=swellDev.ctl().ui.lyricsView; if(v.active<0||v.rows.length<v.active+4) return "too few lines"; return v.rows.filter((r,k)=>r.opacity!==v._opacityFor(k,v.active)).length})()')" "(true, '0')"
ev 'swellDev.move(10, 500)' >/dev/null
sleep 1
check "pointer leaving closes it" "$(val s.p)" "0"
check "no focus taken" "$(ev 'global.stage.key_focus === null || global.stage.key_focus === global.stage')" "(true, 'true')"
gsettings set org.gnome.desktop.interface accent-color 'teal'; sleep 0.3
ev 'swellDev.ctl().player.playPause(); true' >/dev/null
sleep 2
check "pausing stops the background" "$(stands)" "still"
ev 'swellDev.ctl()._seek(20.4e6); true' >/dev/null; sleep 0.3; at=$(field)
ev 'swellDev.ctl()._seek(41.2e6); true' >/dev/null; sleep 0.3; elsewhere=$(field)
ev 'swellDev.ctl()._seek(20.4e6); true' >/dev/null; sleep 0.3
[ "$at" != "$elsewhere" ] && pass "seeking moves the background, paused too" || fail "seeking moves the background, paused too"
check "the same place in the song looks the same" "$(field)" "$at"
ev 'swellDev.ctl().player.playPause(); true' >/dev/null
sleep 2
check "resuming starts it again" "$(stands)" "moving"
SET="gsettings --schemadir $XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas set org.gnome.shell.extensions.$NAME"
$SET visualizer false; sleep 1.5
check "turned off, it stands still" "$(stands)" "still"
$SET visualizer true; sleep 1.5
check "and moves when it's on again" "$(stands)" "moving"
ev 'swellDev.ctl().player.next(); true' >/dev/null; sleep 4
capture_on && pass "a song that isn't prepared is captured" || fail "a song that isn't prepared is captured"
for i in 1 2 3 4 5 6 7 8; do m=$(stands); [ "$m" = moving ] && break; done     # the test song has quiet stretches
check "and its background moves with what's heard" "$m" "moving"
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 2
capture_on && fail "pause stops capture" || pass "pause stops capture"
check "pausing stops the background" "$(stands)" "still"
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 2
capture_on && pass "resume restarts capture" || fail "resume restarts capture"
$SET visualizer false; sleep 1.5
capture_on && fail "turned off, nothing is captured" || pass "turned off, nothing is captured"
$SET visualizer true; sleep 2
capture_on && pass "and it is again when it's on" || fail "and it is again when it's on"
# Its analysis gets done while it plays: the first song's will do.
T="$XDG_DATA_HOME/$NAME/tracks"
python3 - "$T"/*.json "$T/$(gjs -m "$REPO/src/helper/sidecar-key.js" 'CHYL & k?d' 'Distant Dreams').json" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1])); doc['match'] = dict(artist='CHYL & k?d', title='Distant Dreams', duration_s=40)
json.dump(doc, open(sys.argv[-1], 'w'))
PY
ev 'swellDev.ctl().prep.onPrepared(); true' >/dev/null; sleep 1.5
check "a song that's prepared while it plays goes over to its plan" "$(val s.from)" "tracks"
capture_on && fail "and isn't captured any more" || pass "and isn't captured any more"
gnome-extensions disable "$UUID" 2>/dev/null || gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.DisableExtension "$UUID" >/dev/null
sleep 1.5
helper_on && fail "disable leaves no helper" || pass "disable leaves no helper"
capture_on && fail "disable leaves no capture" || pass "disable leaves no capture"
check "disable removes the actors" "$(ev 'String(Main.panel.statusArea["'"$UUID"'"] === undefined)' )" "(true, '\"true\"')"
check "disable restores the accent" "$(gsettings get org.gnome.desktop.interface accent-color)" "'teal'"
gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.EnableExtension "$UUID" >/dev/null
sleep 2
check "re-enable finds the player" "$(val s.shown)" "true"
kill $FAKE
sleep 1.5
check "player gone: pill hidden" "$(val s.shown)" "false"
capture_on && fail "player gone stops capture" || pass "player gone stops capture"

# ----- who gets the pill
J=$HOME/fx/tracks.json
player() { gjs -m "$REPO/dev/fake-mpris.js" --name "$1" --identity "$2" --status "$3" --mode precise "$4" >/dev/null 2>&1 & echo $!; }
cat > $HOME/phone.json <<X
[{"title":"News Reporter - Intro","artist":"2026-10-29","album":"","length_s":30}]
X
P=$(player Valent.Player0 "Nothing Widgets" Paused $HOME/phone.json); sleep 1.5
check "paused forwarded player doesn't claim the pill" "$(val s.shown)" "false"
kill $P; sleep 1
P=$(player local1 "Local One" Paused $J); sleep 1.5
check "paused player that never played doesn't claim it" "$(val s.shown)" "false"
kill $P; sleep 1
V=$(player Valent.Player0 "Nothing Widgets" Playing $HOME/phone.json); sleep 1.5
check "forwarded player may play when nothing local is around" "$(val s.player)" "org.mpris.MediaPlayer2.Valent.Player0"
L=$(player local1 "Local One" Playing $J); sleep 1.5
check "a local player beats a forwarded one" "$(val s.player)" "org.mpris.MediaPlayer2.local1"
kill $V; sleep 1; V=$(player Valent.Player0 "Nothing Widgets" Playing $HOME/phone.json); sleep 1.5
check "a forwarded player starting doesn't take over" "$(val s.player)" "org.mpris.MediaPlayer2.local1"
L2=$(player local2 "Local Two" Playing $J); sleep 1.5
check "the most recently playing local player wins" "$(val s.player)" "org.mpris.MediaPlayer2.local2"
kill $L $L2; sleep 1.5
check "with no local left, the forwarded one shows" "$(val s.player)" "org.mpris.MediaPlayer2.Valent.Player0"
S2="gsettings --schemadir $XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas"
SEEN=$($S2 get org.gnome.shell.extensions.$NAME seen-players)
check "settings lists the player on the pill first" "${SEEN:0:20}" "['id:Nothing Widgets"
$S2 set org.gnome.shell.extensions.$NAME ignored-players "['id:Nothing Widgets']"; sleep 1.5
check "switching a player off in settings hides it by identity" "$(val s.shown)" "false"
$S2 set org.gnome.shell.extensions.$NAME ignored-players "[]"; sleep 1.5
check "switching it back on brings it back" "$(val s.player)" "org.mpris.MediaPlayer2.Valent.Player0"
kill $V
